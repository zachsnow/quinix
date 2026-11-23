namespace kernel {
  namespace syscall {
    .constant global EXIT: byte = 0x0;
    .constant global READ: byte = 0x1;
    .constant global WRITE: byte = 0x2;
    .constant global OPEN: byte = 0x3;
    .constant global CLOSE: byte = 0x4;
    .constant global CREATE: byte = 0x5;
    .constant global DESTROY: byte = 0x6;
    .constant global SPAWN: byte = 0x7;
    .constant global YIELD: byte = 0x8;
    .constant global DISPLAY_OPEN: byte = 0x9;
    .constant global DISPLAY_FLIP: byte = 0xA;
    .constant global DISPLAY_CLOSE: byte = 0xB;
    .constant global KEY_STATE: byte = 0xC;
    .constant global KEY_ASCII: byte = 0xD;
    .constant global CLOCK_NOW: byte = 0xE;

    type syscall = struct {
      syscall: byte;
      arg0: byte;
      arg1: byte;
      arg2: byte;
    };

    // Syscall handler function type
    type handler = (syscall) => byte;

    // Syscall handler - called by trampoline which handles stack switching and INT return.
    .export function _syscall_interrupt(): void {
      // Arguments are passed in r0...r3.
      var sc = syscall {
        syscall = interrupts::state->registers[0],
        arg0 = interrupts::state->registers[1],
        arg1 = interrupts::state->registers[2],
        arg2 = interrupts::state->registers[3],
      };

      // For now if we make an invalid syscall, we just exit.
      if(sc.syscall < 0 || sc.syscall >= len syscalls){
        log("syscall: invalid");
        _exit(sc);
        return;
      }

      // Remember the calling task: some syscalls (EXIT, YIELD) switch tasks,
      // after which interrupts::state holds a different task's registers.
      // Only write the result if we are returning to the caller.
      var caller = scheduler::current_task;
      var fn = syscalls[sc.syscall];
      var result = fn(sc);
      if(scheduler::current_task == caller){
        interrupts::state->registers[0] = result;
      }
    }

    global syscalls: handler[] = [
      _exit,
      _read,
      _write,
      _open,
      _close,
      _create,
      _destroy,
      _spawn,
      _yield,
      _display_open,
      _display_flip,
      _display_close,
      _key_state,
      _key_ascii,
      _clock_now,
    ];

    // Translate the user virtual range [p, p + size) to a physical pointer,
    // or return null if any part of it is not mapped in the current process
    // with the given flags. See memory::translate_range.
    function _user_range(p: * byte, size: byte, f: byte): * byte {
      var current = process::current_process();
      return memory::translate_range(current->table, p, size, f | memory::flags::PRESENT);
    }

    // A user-space slice, validated and translated: `data` is the physical
    // address of the slice's elements (valid for `length` words with the
    // requested flags), or null if the slice is invalid.
    type user_slice = struct {
      data: * byte;
      length: byte;
    };

    // Read a user-space slice header ([pointer][length][capacity]) at
    // virtual address `slice_addr` and validate its data range.
    function _user_slice(slice_addr: * byte, f: byte): user_slice {
      var result = user_slice { data = null, length = 0 };
      var header = _user_range(slice_addr, 2, memory::flags::READ);
      if(!header){
        log("syscall: invalid slice header");
        return result;
      }
      var data_virt = <unsafe * byte>header[unsafe 0];
      var length = header[unsafe 1];
      var data = _user_range(data_virt, length, f);
      if(!data){
        log("syscall: invalid slice data");
        return result;
      }
      result.data = data;
      result.length = length;
      return result;
    }

    // Copy a user-space string slice (e.g. a path) into `dest`.
    // Returns the number of characters copied, or -1 if the slice is invalid,
    // empty, or longer than `dest`.
    function _copy_user_string(slice_addr: * byte, dest: byte[]): byte {
      var us = _user_slice(slice_addr, memory::flags::READ);
      if(!us.data || us.length == 0 || us.length > cap dest){
        return -1;
      }
      for(var i: byte = 0; i < us.length; i = i + 1){
        dest[i] = us.data[unsafe i];
      }
      return us.length;
    }

    // QFS handles start at 0x10 to avoid collision with special handles.
    .constant global FILE_HANDLE_BASE: byte = 0x10;

    // Map a user handle to a QFS file slot owned by the current process,
    // or -1 if the handle is not a file handle owned by the caller.
    function _file_slot(h: fs::handle): byte {
      var handle = <byte>h;
      if(handle < FILE_HANDLE_BASE){
        return -1;
      }
      var slot = handle - FILE_HANDLE_BASE;
      var current = process::current_process();
      if(fs::qfs::file_owner(slot) != current->id){
        return -1;
      }
      return slot;
    }

    function _exit(sc: syscall): byte {
      log("syscall: exit");
      var process = process::current_process();
      process::destroy_process(process);
      return 0;
    }

    // WRITE: arg0 = handle, arg1 = address of a byte[] slice.
    // Returns the number of bytes written, or -1 on error.
    function _write(sc: syscall): byte {
      var handle = <fs::handle>sc.arg0;
      var us = _user_slice(<unsafe * byte>sc.arg1, memory::flags::READ);
      if (!us.data) {
        log("syscall: write: invalid slice");
        return -1;
      }

      if (handle == fs::handle::OUTPUT) {
        for (var i: byte = 0; i < us.length; i = i + 1) {
          fs::write_byte(handle, us.data[unsafe i]);
        }
        return us.length;
      }

      var slot = _file_slot(handle);
      if (slot == -1) {
        return -1;
      }
      return fs::qfs::file_write(slot, us.data, us.length);
    }

    // READ: arg0 = handle, arg1 = address of a byte[] slice; reads up to
    // `len` of the slice. Returns the number of bytes read, or -1 on error.
    function _read(sc: syscall): byte {
      var handle = <fs::handle>sc.arg0;
      var us = _user_slice(<unsafe * byte>sc.arg1, memory::flags::WRITE);
      if (!us.data) {
        log("syscall: read: invalid slice");
        return -1;
      }

      if (handle == fs::handle::INPUT) {
        var temp_buffer: byte[256];
        var read_limit: byte = us.length > 256 ? 256 : us.length;
        var temp_slice = temp_buffer[0:read_limit];
        var read_count = std::buffered::read(
          &peripherals::debug_input->control,
          &peripherals::debug_input->size,
          &peripherals::debug_input->buffer[unsafe 0],
          temp_slice
        );
        if (read_count == -1) {
          return -1;
        }
        for (var i: byte = 0; i < read_count; i = i + 1) {
          us.data[unsafe i] = temp_buffer[i];
        }
        return read_count;
      }

      var slot = _file_slot(handle);
      if (slot == -1) {
        return -1;
      }
      return fs::qfs::file_read(slot, us.data, us.length);
    }

    // OPEN: arg0 = address of a path slice, arg1 = mode (0 = read,
    // 1 = write/truncate, 2 = append). Returns a handle, or -1 on error.
    function _open(sc: syscall): byte {
      var path_buffer: byte[64];
      var n = _copy_user_string(<unsafe * byte>sc.arg0, path_buffer);
      if (n == -1) {
        return -1;
      }

      var mode = sc.arg1;
      if (mode != fs::qfs::MODE_READ && mode != fs::qfs::MODE_WRITE && mode != fs::qfs::MODE_APPEND) {
        return -1;
      }

      var slot = fs::qfs::file_open(path_buffer[0:n], mode);
      if (slot == -1) {
        return -1;
      }
      fs::qfs::file_set_owner(slot, process::current_process()->id);
      return slot + FILE_HANDLE_BASE;
    }

    // CLOSE: arg0 = handle. Returns 0 on success, -1 on error.
    function _close(sc: syscall): byte {
      var handle = <fs::handle>sc.arg0;

      // Don't close special handles.
      if (handle == fs::handle::OUTPUT || handle == fs::handle::INPUT) {
        return 0;
      }

      var slot = _file_slot(handle);
      if (slot == -1) {
        return -1;
      }
      if (fs::qfs::file_close(slot)) {
        return 0;
      }
      return -1;
    }

    // CREATE: arg0 = address of a path slice. Creates an empty file if it
    // does not exist. Returns 0 on success, -1 on failure.
    function _create(sc: syscall): byte {
      var path_buffer: byte[64];
      var n = _copy_user_string(<unsafe * byte>sc.arg0, path_buffer);
      if (n == -1) {
        return -1;
      }
      if (!fs::qfs::create(path_buffer[0:n])) {
        return -1;
      }
      return 0;
    }

    // DESTROY: arg0 = address of a path slice. Deletes a file or an empty
    // directory. Returns 0 on success, -1 on failure.
    function _destroy(sc: syscall): byte {
      var path_buffer: byte[64];
      var n = _copy_user_string(<unsafe * byte>sc.arg0, path_buffer);
      if (n == -1) {
        return -1;
      }
      if (!fs::qfs::remove(path_buffer[0:n])) {
        return -1;
      }
      return 0;
    }

    // SPAWN: arg0 = address of a path slice, arg1 = address of an args slice
    // (or 0 for no args). Loads the executable as a child of the caller and
    // schedules it; the caller continues running. Returns the child's PID,
    // or -1 on failure. Children are killed when their parent exits; there
    // is no syscall to wait for a child.
    function _spawn(sc: syscall): byte {
      var path_buffer: byte[64];
      var n = _copy_user_string(<unsafe * byte>sc.arg0, path_buffer);
      if (n == -1) {
        return -1;
      }

      var args_buffer: byte[128];
      var args_len: byte = 0;
      if (sc.arg1) {
        var us = _user_slice(<unsafe * byte>sc.arg1, memory::flags::READ);
        if (!us.data || us.length > cap args_buffer) {
          return -1;
        }
        for (var i: byte = 0; i < us.length; i = i + 1) {
          args_buffer[i] = us.data[unsafe i];
        }
        args_len = us.length;
      }

      var parent = process::current_process();
      var pid = process::load_executable(path_buffer[0:n], parent->id, args_buffer, args_len);
      if (!pid) {
        return -1;
      }
      return pid;
    }

    function _yield(sc: syscall): byte {
      // Set the caller's result before its state is saved; the dispatcher
      // won't write r0 since we (usually) return to a different task.
      interrupts::state->registers[0] = 0;
      scheduler::_schedule_task(interrupts::state);
      return 0;
    }

    // Display state
    .constant global FRAMEBUFFER_VIRTUAL_BASE: byte = 0x40000;
    global display_owner_pid: byte = 0;
    global display_fb_phys: byte = 0;

    // DISPLAY_OPEN: arg0 = address of a 3-word result {fb_addr, width, height},
    // arg1 = width, arg2 = height. Returns 0 on success, -1 on failure.
    function _display_open(sc: syscall): byte {
      log("syscall: display_open");

      if (!peripherals::display) {
        log("syscall: display_open: no display");
        return -1;
      }
      if (display_owner_pid) {
        log("syscall: display_open: already owned");
        return -1;
      }

      var width = sc.arg1;
      var height = sc.arg2;
      if (!width || !height || width > 1920 || height > 1080) {
        log("syscall: display_open: invalid dimensions");
        return -1;
      }
      var fb_size = width * height;

      // Validate the result pointer before allocating anything.
      var result_ptr = _user_range(<unsafe *byte>sc.arg0, 3, memory::flags::WRITE);
      if (!result_ptr) {
        log("syscall: display_open: bad result pointer");
        return -1;
      }

      var fb_phys = memory::allocate_physical_memory(fb_size);
      if (!fb_phys) {
        log("syscall: display_open: out of memory");
        return -1;
      }

      var proc = process::current_process();
      if (!memory::add_page(
        proc->table,
        FRAMEBUFFER_VIRTUAL_BASE,
        fb_phys,
        fb_size,
        memory::flags::PRESENT | memory::flags::READ | memory::flags::WRITE
      )) {
        log("syscall: display_open: add_page failed");
        memory::deallocate_physical_memory(fb_phys);
        return -1;
      }

      // Rebuild MMU cache with new page
      memory::use_table(proc->table);

      // Configure the display peripheral only once everything has succeeded.
      var disp = peripherals::display;
      disp[unsafe 1] = width;
      disp[unsafe 2] = height;
      disp[unsafe 3] = fb_phys;

      result_ptr[unsafe 0] = FRAMEBUFFER_VIRTUAL_BASE;
      result_ptr[unsafe 1] = width;
      result_ptr[unsafe 2] = height;

      display_owner_pid = proc->id;
      display_fb_phys = fb_phys;
      log("syscall: display_open: ok");
      return 0;
    }

    function _display_flip(sc: syscall): byte {
      if (!peripherals::display) {
        return -1;
      }

      var proc = process::current_process();
      if (proc->id != display_owner_pid) {
        return -1;
      }

      // Write FLIP command to display peripheral control register
      var disp = peripherals::display;
      disp[unsafe 0] = 0x01;  // FLIP

      // Spin-wait for completion
      std::wait_while(disp, 0x02);  // PENDING

      return 0;
    }

    function _display_close(sc: syscall): byte {
      log("syscall: display_close");

      var proc = process::current_process();
      if (proc->id != display_owner_pid) {
        return -1;
      }

      // Unmap the framebuffer from the owner and rebuild the MMU cache.
      memory::remove_page(proc->table, FRAMEBUFFER_VIRTUAL_BASE);
      memory::use_table(proc->table);
      release_display(proc->id);
      return 0;
    }

    function _key_state(sc: syscall): byte {
      if (!peripherals::keyboard) {
        return 0;
      }
      return peripherals::keyboard[unsafe 0];
    }

    // Check if an ASCII key is held. arg0 = ASCII code (0-127).
    // Returns 1 if held, 0 if not.
    function _key_ascii(sc: syscall): byte {
      if (!peripherals::keyboard) {
        return 0;
      }
      var ascii = sc.arg0;
      if (ascii > 127) {
        return 0;
      }
      var word = 1 + (ascii / 32);
      var bit: byte = 1;
      var shift = ascii % 32;
      while (shift > 0) {
        bit = bit * 2;
        shift = shift - 1;
      }
      if (peripherals::keyboard[unsafe word] & bit) {
        return 1;
      }
      return 0;
    }

    // Return milliseconds since VM start from clock peripheral.
    function _clock_now(sc: syscall): byte {
      if (!peripherals::clock) {
        return 0;
      }
      return *peripherals::clock;
    }

    // Release the display if owned by `pid`, detaching and freeing the
    // framebuffer. The caller is responsible for unmapping it (or for
    // destroying the owner's page table).
    function release_display(pid: byte): void {
      if (display_owner_pid != pid) {
        return;
      }
      if (peripherals::display) {
        peripherals::display[unsafe 3] = 0;
      }
      memory::deallocate_physical_memory(display_fb_phys);
      display_owner_pid = 0;
      display_fb_phys = 0;
    }

    function init(): void {
      log("syscall: initializing...");
      // Register syscall trampoline to handle interrupt 0x80.
      // The trampoline switches to kernel stack before calling _syscall_interrupt.
      support::interrupt(interrupts::SYSCALL, support::syscall_trampoline);
      log("syscall: initialized");
    }
  }
}