namespace kernel {
  namespace process {
    // Configuration
    .constant global DEFAULT_EXECUTABLE_BASE: byte = 0x1000;
    .constant global DEFAULT_EXECUTABLE_SIZE: byte = 0x8000;  // 32KB
    // The user allocator (user/alloc.qll) manages a heap of std::HEAP_SIZE.
    .constant global DEFAULT_HEAP_SIZE: byte = std::HEAP_SIZE;
    .constant global DEFAULT_STACK_SIZE: byte = 0x10000;      // 64KB
    .constant global MAX_PROCESSES: byte = 32;

    type process = struct {
      id: byte;
      parent_id: byte;  // 0 means no parent
      task: * scheduler::task;
      table: * memory::table;
    };

    // Note: not initialized to `null`; the compiler currently reserves only
    // one word for a slice-typed global initialized to `null`.
    global processes: std::vector<* process> = std::vector::create<* process>(MAX_PROCESSES);

    function _fault_reason_string(reason: fault_reason): byte[] {
      if (reason == fault_reason::INVALID_INSTRUCTION) {
        return "invalid instruction";
      }
      if (reason == fault_reason::UNIMPLEMENTED_INSTRUCTION) {
        return "unimplemented instruction";
      }
      if (reason == fault_reason::MEMORY_FAULT) {
        return "memory fault";
      }
      if (reason == fault_reason::OUT_OF_BOUNDS) {
        return "out of bounds";
      }
      if (reason == fault_reason::INVALID_INTERRUPT) {
        return "invalid interrupt";
      }
      return "unknown";
    }

    function _abort_reason_string(reason: abort_reason): byte[] {
      if (reason == abort_reason::NULL_POINTER) {
        return "null pointer";
      }
      if (reason == abort_reason::OUT_OF_BOUNDS) {
        return "index out of bounds";
      }
      if (reason == abort_reason::CAPACITY) {
        return "capacity exceeded";
      }
      return "unknown";
    }

    // Report `event` (e.g. "fault") at the interrupted instruction, and kill the
    // current process. The interrupt then returns to a *different* task.
    function _kill_current(event: byte[], reason: byte[]): void {
      std::console::print("process: ");
      std::console::print(event);
      std::console::print(" at ");
      print_hex(interrupts::state->ip);
      std::console::print(": ");
      std::console::print(reason);
      std::console::print("\n");
      destroy_process(current_process());
    }

    // Error handler - called by trampoline which handles stack switching and INT return.
    .export function _error_interrupt(): void {
      var reason = *fault_reason::reason;
      var ip = interrupts::state->ip;

      // A fault while the kernel task is running is a kernel bug.
      if (!scheduler::current_task || !scheduler::current_task->table) {
        std::console::print("kernel fault at ");
        print_hex(ip);
        std::console::print(": ");
        std::console::print(_fault_reason_string(reason));
        std::console::print("\n");
        panic("kernel: fault in kernel mode");
      }

      _kill_current("fault", _fault_reason_string(reason));
    }

    // Abort handler - called by trampoline. A user program failed a runtime
    // check; its r0 holds an `abort_reason`.
    .export function _abort_interrupt(): void {
      _kill_current("abort", _abort_reason_string(interrupts::state->registers[0]));
    }

    function create_process(binary: byte[], parent_id: byte, args: byte[], args_len: byte): byte {
      log("process: create_process start");

      // Check process limit
      if(len processes >= MAX_PROCESSES){
        log("process: max processes reached");
        return 0;
      }

      // Allocate a new virtual memory table for our new process.
      //
      // TODO: parse out sizing information from the binary header?
      var executable_base = DEFAULT_EXECUTABLE_BASE;
      var executable_size = DEFAULT_EXECUTABLE_SIZE;
      var heap_size = DEFAULT_HEAP_SIZE;
      var stack_size = DEFAULT_STACK_SIZE;

      log("process: creating table");
      var table = memory::create_table(executable_base, executable_size, heap_size, stack_size);
      if(!table){
        log("process: failed to create memory table");
        return 0;
      }

      // Create a task. We start execution at the executable base (0x1000),
      // just like the VM does.  We initialize all registers to 0x0 except
      // the QLLC stack pointer, which initialize to the top of the stack.
      log("process: creating task");
      var task = scheduler::create_task();
      if (!task) {
        memory::destroy_table(table);
        return 0;
      }
      task->state.ip = executable_base;

      // Virtual layout comes from the table: page 1 is the heap, page 2 the stack.
      var heap_base = memory::table_page(table, 1)->virtual_address;
      var stack_base = memory::table_page(table, 2)->virtual_address;
      var sp = stack_base + stack_size;

      // r34 = heap base; see user/entrypoint.qasm and user/alloc.qll.
      task->state.registers[34] = heap_base;

      // Copy args to the top of the stack and pass via callee-save registers.
      // Args data is placed at the top of the stack (highest addresses).
      // r32 = pointer to args data (virtual address), r33 = args length
      // SP is set below the args data.
      var stack_page = memory::table_page(table, 2);
      var stack_phys = <unsafe * byte>(<byte>stack_page->physical_address);
      if (args_len > stack_size / 2) {
        args_len = stack_size / 2;
      }
      if (args_len > 0) {
        log("process: copying args to stack");

        // Args data at top of stack: offset = stack_size - args_len
        var args_data_offset = stack_size - args_len;

        // Copy args data to physical memory
        var args_dest = <unsafe * byte>(<unsafe byte>stack_phys + args_data_offset);
        for (var j: byte = 0; j < args_len; j = j + 1) {
          args_dest[unsafe j] = args[j];
        }

        // Set r32 = virtual address of args data
        task->state.registers[32] = stack_base + args_data_offset;
        // Set r33 = args length
        task->state.registers[33] = args_len;
        // SP points below the args data
        sp = stack_base + args_data_offset;
        log("process: args setup complete");
      } else {
        log("process: no args");
        // No args: r32 = 0 (null pointer), r33 = 0 (zero length)
        task->state.registers[32] = 0;
        task->state.registers[33] = 0;
        // SP stays at top of stack
      }

      task->state.registers[63] = sp;
      // Set the task's page table for context switching
      task->table = table;

      // Create a process.
      log("process: creating process struct");
      var process = new process = process {
        id = task->id,
        parent_id = parent_id,
        task = task,
        table = table,
      };
      if (!process) {
        log("process: failed to create process struct");
        scheduler::destroy_task(task);
        memory::destroy_table(table);
        return 0;
      }

      std::vector::add(&processes, process);

      // Copy the binary into memory (page index 0 is the executable section).
      var exec_page = memory::table_page(table, 0);
      var dest = <unsafe * byte>(<byte>exec_page->physical_address);
      var src = &binary[0];

      for(var i = 0; i < len binary; i = i + 1){
        dest[unsafe i] = src[unsafe i];
      }

      // Add the task to the task queue.
      log("process: enqueuing task");
      scheduler::enqueue_task(process->task);

      log("process: created process");
      return process->id;
    }

    function _kill_children(parent_id: byte): void {
      // Find all children of this process and kill them recursively
      var i = 0;
      while(i < len processes){
        if(processes[i]->parent_id == parent_id){
          destroy_process(processes[i]);
          // Restart loop since we modified the vector
          i = 0;
        }
        else {
          i = i + 1;
        }
      }
    }

    function destroy_process(process: * process): void {
      if(!process){
        panic("process: invalid process");
      }

      log("process: destroying process");

      // Close (and flush) any files left open by this process.
      fs::qfs::close_all(process->id);

      // Release display if this process owns it
      syscall::release_display(process->id);

      // First kill all children recursively
      _kill_children(process->id);

      var i = std::vector::find(processes, process);
      if(i == -1){
        panic("process: unknown process");
      }
      std::vector::remove(&processes, i);

      memory::destroy_table(process->table);
      scheduler::destroy_task(process->task);
      delete process;
    }

    function _find_process(process: * process, t: * scheduler::task): bool {
      return process->task == t;
    }

    function current_process(): * process {
      // Find the current process.
      var i = std::vector::find_by(processes, _find_process, scheduler::current_task);
      if(i == -1){
        panic("process: current_process: current process not found");
      }
      return processes[i];
    }

    // Check if a process with the given PID exists.
    function exists(pid: byte): bool {
      for (var i: byte = 0; i < len processes; i = i + 1) {
        if (processes[i]->id == pid) {
          return true;
        }
      }
      return false;
    }

    // Wait for a process to exit. Called from the kernel task. Interrupts are
    // enabled only while waiting: a process may exit during any interrupt, so
    // the process list must not be read with interrupts enabled.
    function wait(pid: byte): void {
      while (exists(pid)) {
        support::enable_interrupts();
        support::wait_for_interrupt();
        support::disable_interrupts();
      }
    }

    // Load an executable from QFS and create a process. The file must be
    // marked executable. Returns the new PID, or 0 on failure.
    function load_executable(path: byte[], parent_id: byte, args: byte[], args_len: byte): byte {
      log("load: opening file");
      var slot = fs::qfs::file_open(path, fs::qfs::MODE_READ);
      if (slot == -1) {
        log("load: file not found");
        return 0;
      }
      if ((fs::qfs::file_flags(slot) & fs::qfs::DIRENT_EXECUTABLE) == 0) {
        log("load: not executable");
        fs::qfs::file_close(slot);
        return 0;
      }

      // Allocate buffer matching the executable page size. Binaries larger than
      // this can't fit in the executable page and must be rejected.
      var max_size = DEFAULT_EXECUTABLE_SIZE;
      var binary = new byte[max_size];
      if (len binary == 0) {
        log("load: out of memory");
        fs::qfs::file_close(slot);
        return 0;
      }
      var ptr = &binary[0];
      var total: byte = 0;

      // Read words (not bytes) since binaries are 32-bit word-oriented.
      log("load: reading file");
      var n = fs::qfs::file_read_words(slot, ptr, max_size);
      while (n > 0) {
        total = total + n;
        ptr = <unsafe *byte>(<unsafe byte>ptr + n);
        n = fs::qfs::file_read_words(slot, ptr, max_size - total);
      }

      // Check if the file had more data than we could read.
      var overflow = false;
      if (total == max_size) {
        var dummy: byte = 0;
        if (fs::qfs::file_read_words(slot, &dummy, 1) > 0) {
          overflow = true;
        }
      }

      len binary = total;
      fs::qfs::file_close(slot);

      if (overflow) {
        log("load: binary too large for executable page");
        delete binary;
        return 0;
      }

      if (total == 0) {
        log("load: no data read");
        delete binary;
        return 0;
      }

      log("load: creating process");
      var pid = create_process(binary, parent_id, args, args_len);
      delete binary;
      return pid;
    }

    function init(): void {
      log("process: initializing...");


      // Register error and abort handlers.
      // Use trampolines which switch to kernel stack before calling handlers.
      support::interrupt(interrupts::ERROR, support::error_trampoline);
      support::interrupt(interrupts::ABORT, support::abort_trampoline);

      log("process: initialized");
    }
  }
}