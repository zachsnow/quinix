namespace kernel {
  namespace scheduler {
    type task = struct {
      id: byte;
      state: interrupts::state;
      table: * memory::table;
      next: * task;

      // Set while the task is blocked reading console input. `input_data` is
      // the physical address to read into.
      waiting_for_input: bool;
      input_data: * byte;
      input_length: byte;
    };

    global current_task: * task = null;
    global tasks: * task = null;

    function _restore_current_task(): void {
      *interrupts::state = current_task->state;
      memory::use_table(current_task->table);
    }

    // Block the current task until a line of console input arrives. The result
    // is written to the task's saved r0. The caller must then schedule.
    function block_on_input(data: * byte, length: byte): void {
      current_task->waiting_for_input = true;
      current_task->input_data = data;
      current_task->input_length = length;
      input::start();
    }

    // If console input has arrived, give it to the longest-lived task waiting
    // for it, and unblock that task. If no task is waiting, leave the input for
    // the next reader.
    function _finish_input(): void {
      if (!input::ready()) {
        return;
      }
      var reader: * task = null;
      var waiting: byte = 0;
      for (var t = tasks; !!t; t = t->next) {
        if (t->waiting_for_input) {
          reader = t;
          waiting = waiting + 1;
        }
      }
      if (!reader) {
        return;
      }
      reader->state.registers[0] = input::take(reader->input_data, reader->input_length);
      reader->waiting_for_input = false;
      if (waiting > 1) {
        input::start();
      }
    }

    // Choose the next task to run: the first runnable user task after `from`,
    // looping around and considering `from` itself last. If every user task is
    // blocked (or there are none), the kernel task runs.
    function _next_task(from: * task): * task {
      var kernel_task: * task = null;
      var t = from;
      while (true) {
        t = t->next;
        if (!t) {
          t = tasks;
        }
        if (t->id == 0) {
          kernel_task = t;
        } else if (!t->waiting_for_input) {
          return t;
        }
        if (t == from) {
          break;
        }
      }
      return kernel_task;
    }

    // Save the interrupted task's registers and switch to the next task.
    function _schedule_task(state: * interrupts::state): void {
      // Invalid state.
      if(!current_task || !tasks){
        panic("scheduler: no tasks!");
      }

      // Save before finishing input, which may set the current task's result.
      current_task->state = *state;
      _finish_input();
      current_task = _next_task(current_task);
      _restore_current_task();
    }

    // Timer handler - called by trampoline which handles stack switching and INT return.
    .export function _timer_interrupt(): void {
      _schedule_task(interrupts::state);
    }

    global id: byte = 0;

    function create_task(): * task {
      log("scheduler: creating task");
      var task = new task;
      log("scheduler: task allocated");
      if (!task) {
        log("scheduler: task allocation failed");
        return null;
      }
      task->id = id;
      id = id + 1;
      log("scheduler: task created");
      return task;
    }

    function enqueue_task(task: * task): void {
      task->next = tasks;
      tasks = task;
    }

    function destroy_task(task: * task): void {
      log("scheduler: destroy_task start");
      if(!task){
        panic("scheduler: destroy: no task");
      }
      if(task->id == 0){
        panic("scheduler: destroy: destroying PID 0");
      }

      var destroyed_current_task = task == current_task;
      log("scheduler: removing task from list");

      std::ilist::remove(&tasks, task);
      delete task;
      log("scheduler: task removed");

      // If we destroyed the current task, switch to another.
      if(destroyed_current_task){
        log("scheduler: destroyed current task");
        if(!tasks){
          panic("scheduler: no tasks after destroy");
        }
        current_task = _next_task(tasks);
        log("scheduler: restoring other task state");
        _restore_current_task();
      }
      log("scheduler: destroy_task done");
    }

    function init(): void {
      log("scheduler: initializing...");

      // Create task 0. When we receive our first
      // request to schedule a task, this is the task
      // that we"ll record as having been currently running.
      var task: * task = create_task();
      task->next = null;  // Explicitly initialize to null
      task->table = null;
      tasks = task;
      current_task = task;

      // Configure hardware timer interrupt handler.
      // Use trampoline which switches to kernel stack before calling handler.
      support::interrupt(interrupts::TIMER, support::timer_trampoline);
      *peripherals::timer = 10;  // Timer interval for preemption (ms)
    }
  }
}
