// Userspace allocator wrapper.
// The kernel passes the virtual address of the process heap in r34;
// user/entrypoint.qasm stores it in `system::heap_base` before global
// initialization. The heap size is std::HEAP_SIZE; the kernel maps a heap
// of exactly that size (kernel::process::DEFAULT_HEAP_SIZE).
namespace system {
  .extern global heap_base: byte;

  function _ensure_heap(): void {
    if (!std::heap) {
      std::heap = <unsafe * byte>heap_base;
    }
  }

  .export function alloc(size: byte): * byte {
    _ensure_heap();
    return std::alloc(size);
  }

  .export function dealloc(pointer: * byte): void {
    _ensure_heap();
    std::dealloc(pointer);
  }
}
