// Buffered I/O utilities for memory-mapped peripherals.
// Layout: base+0=control, base+1=capacity, base+2=size, base+3+=buffer
namespace std::buffered {
  .constant global READY: byte = 0x0;
  .constant global WRITE: byte = 0x1;
  .constant global READ: byte = 0x2;
  .constant global PENDING: byte = 0x3;
  .constant global ERROR: byte = 0xffffffff;

  // Write to a buffered peripheral.
  // Data larger than the peripheral's capacity (at control + 1) is written
  // in chunks: each chunk's `size` is the remaining length, so the
  // peripheral knows more data follows while `size` exceeds its capacity.
  // Returns: true when the peripheral has returned to the `READY` state
  // after writing, false otherwise.
  function write(control: *byte, size: *byte, buffer: *byte, data: string): bool {
    var capacity = *<unsafe *byte>(<unsafe byte>control + 1);
    if (capacity == 0) {
      return false;
    }
    var offset: byte = 0;
    while (true) {
      var remaining = len data - offset;
      var n = remaining > capacity ? capacity : remaining;
      *size = remaining;
      for (var i: byte = 0; i < n; i = i + 1) {
        buffer[unsafe i] = data[offset + i];
      }

      *control = WRITE;
      std::wait_while(control, PENDING);
      if (*control != READY) {
        return false;
      }

      offset = offset + n;
      if (offset >= len data) {
        return true;
      }
    }
    return false;
  }

  // Read the size of available data from a buffered peripheral.
  function read_size(control: *byte, size: *byte): byte {
    return *size;
  }

  // Read from a buffered peripheral.
  // Returns: number of bytes read, or -1 on error.
  // Note: The caller must set `len data` based on the return value.
  function read(control: *byte, size: *byte, buffer: *byte, data: byte[]): byte {
    *control = READ;
    std::wait_while(control, PENDING);

    if (*control != READY) {
      return -1;
    }

    var read_size = *size;
    if (read_size > cap data) {
      read_size = cap data;
    }

    for (var i: byte = 0; i < read_size; i = i + 1) {
      data[i] = buffer[unsafe i];
    }

    return read_size;
  }
}
