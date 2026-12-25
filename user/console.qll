// Userspace console using syscalls.
namespace std::console {
  function print(s: string): bool {
    return lib::print(s) != lib::error::GENERIC_ERROR;
  }

  // Returns the number of characters read, or -1 on error.
  function input(buffer: string): byte {
    return <byte>lib::input(buffer);
  }
}
