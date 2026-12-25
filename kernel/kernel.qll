// Outline:
// * Configure all peripherals.
// * Configure interrupt handlers.
// * Enter idle loop.
namespace kernel {
  global verbose: bool = true;

  type error = byte;
  namespace error {
    .constant global PANIC: error = -1;
    .constant global NO_LOG: error = -2;
  }

  type interrupt = byte;

  namespace interrupts {
    .constant global ERROR: interrupt = 0x1;
    .constant global TIMER: interrupt = 0x2;
    .constant global SYSCALL: interrupt = 0x80;
    .constant global ABORT: interrupt = 0x81;

    type state = struct {
      registers: byte[64];
      ip: byte;
    };

    // Point to 0x2 so that registers[0] maps to address 0x2 where VM stores r0.
    global state: * state = <unsafe * state>0x2;

  }

  type fault_reason = byte;
  namespace fault_reason {
    .constant global INVALID_INSTRUCTION: fault_reason = 0x1;
    .constant global UNIMPLEMENTED_INSTRUCTION: fault_reason = 0x2;
    .constant global MEMORY_FAULT: fault_reason = 0x3;
    .constant global OUT_OF_BOUNDS: fault_reason = 0x4;
    .constant global INVALID_INTERRUPT: fault_reason = 0x5;

    // The fault reason is stored at address 0x43 (after 65 saved registers + 2 header bytes).
    global reason: * fault_reason = <unsafe * fault_reason>0x43;
  }

  // When a QLL runtime check fails in a user program, compiled code puts one of
  // these in r0 and triggers interrupts::ABORT. They must match the error codes
  // in src/lowlevel/compiler.ts.
  type abort_reason = byte;
  namespace abort_reason {
    .constant global NULL_POINTER: abort_reason = 0xe0000000;
    .constant global OUT_OF_BOUNDS: abort_reason = 0xe0000001;
    .constant global CAPACITY: abort_reason = 0xe0000002;
  }

  function log(message: byte[]): void {
    if (!verbose) {
      return;
    }

    // If peripherals have been properly configured, just use that.
    if(peripherals::debug_output){
      std::console::print(message);
      std::console::print("\n");
      return;
    }

    // Otherwise search the peripheral table for debug output.
    var debug_output_id: byte = 0x3;
    var table_count = <unsafe * byte>0x200;
    var table_base = <unsafe * byte>0x201;
    for (var i: byte = 0; i < *table_count; i = i + 1) {
      var entry_id = table_base[unsafe i * 2];
      if (entry_id == debug_output_id) {
        var entry_addr = table_base[unsafe i * 2 + 1];
        var base = <unsafe * byte>entry_addr;
        var ctrl = base;
        var sz = <unsafe * byte>(<unsafe byte>base + 2);
        var buf = <unsafe * byte>(<unsafe byte>base + 3);
        std::buffered::write(ctrl, sz, buf, message);
        std::buffered::write(ctrl, sz, buf, "\n");
        return;
      }
    }

    // Otherwise, we're fucked.
    support::halt(error::NO_LOG);
  }

  // Print a number in hex ("0x...") to the console.
  function print_hex(n: byte): void {
    var buf: byte[12];
    std::console::print("0x");
    std::console::print(std::str::utoa(n, buf, 16));
  }

  // Log a message followed by a number in hex.
  function log_n(message: byte[], n: byte): void {
    if (!verbose) {
      return;
    }
    if (!peripherals::debug_output) {
      log(message);
      return;
    }
    std::console::print(message);
    print_hex(n);
    std::console::print("\n");
  }

  function panic(message: byte[]): .abort void {
    // Always report panics, even when not verbose.
    verbose = true;
    log(message);
    support::halt(error::PANIC);
  }

  function init(): void {
    log("kernel: initializing...");

    peripherals::init();
    memory::init();
    process::init();
    syscall::init();
    scheduler::init();
  }
}

function main(): void {
  kernel::support::disable_interrupts();
  kernel::init();

  kernel::log("starting shell...");
  shell::main();
}
