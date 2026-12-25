// Kernel console using debug output/input peripherals directly.
namespace std::console {
  function print(s: string): bool {
    if (!kernel::peripherals::debug_output) {
      return false;
    }
    return std::buffered::write(
      &kernel::peripherals::debug_output->control,
      &kernel::peripherals::debug_output->size,
      &kernel::peripherals::debug_output->buffer[unsafe 0],
      s
    );
  }

  // Read a line of input into buffer, spinning until it arrives.
  // Returns: number of bytes read, or -1 on error.
  // Caller must set `len buffer = result` if needed.
  function input(buffer: string): byte {
    if (!kernel::peripherals::debug_input) {
      return -1;
    }
    kernel::input::start();
    while (!kernel::input::ready()) {}
    return kernel::input::take(&buffer[0], cap buffer);
  }
}

// Asynchronous console input. At most one read is outstanding on the
// peripheral. If the process that started it is killed, the read stays
// outstanding and its line goes to the next reader.
namespace kernel::input {
  global outstanding: bool = false;

  // Start reading a line, unless a read is already outstanding.
  function start(): void {
    if (!outstanding) {
      outstanding = true;
      peripherals::debug_input->control = std::buffered::READ;
    }
  }

  // Whether an outstanding read has finished (successfully or not).
  function ready(): bool {
    return outstanding && peripherals::debug_input->control != std::buffered::PENDING;
  }

  // Finish a `ready` read, copying up to `capacity` characters to `data`; the
  // rest of the line is dropped. Returns the number copied, or -1 on error.
  function take(data: * byte, capacity: byte): byte {
    outstanding = false;
    if (peripherals::debug_input->control != std::buffered::READY) {
      return -1;
    }
    var n = std::math::min(peripherals::debug_input->size, capacity);
    for (var i: byte = 0; i < n; i = i + 1) {
      data[unsafe i] = peripherals::debug_input->buffer[unsafe i];
    }
    return n;
  }
}
