namespace kernel::memory {
  // Configuration
  .constant global TOTAL_PHYSICAL_MEMORY: byte = 0x400000;  // 4M words (16MB)
  .constant global KERNEL_RESERVED: byte = 0x30000;         // 192K words for kernel
  // The kernel boot stack starts at the top of physical memory (see
  // support.qasm) and grows down; keep it out of the user pool.
  .constant global KERNEL_STACK_RESERVED: byte = 0x10000;   // 64K words
  .constant global CHUNK_SIZE: byte = 0x1000;               // 4K words per chunk
  .constant global MAX_PAGES_PER_PROCESS: byte = 8;

  // Kernel heap is managed by std::alloc (shared/alloc.qll).
  // See kernel/alloc.qll which sets std::heap to 0x20000.

  // User memory pool (for process memory and framebuffers), managed in
  // CHUNK_SIZE chunks. `chunk_map[i]` is 0 if chunk i is free, n > 0 if
  // chunk i starts an allocation of n chunks, and CHUNK_CONTINUED if it is
  // part of an allocation that starts at an earlier chunk.
  .constant global CHUNK_CONTINUED: byte = -1;
  global user_pool_base: byte = 0x0;
  global user_pool_chunks: byte = 0x0;
  global user_pool_used: byte = 0x0;
  global chunk_map: * byte = null;

  type flags = byte;
  namespace flags {
    .constant global PRESENT: byte = 0b0001;
    .constant global READ: byte = 0b0010;
    .constant global WRITE: byte = 0b0100;
    .constant global EXECUTE: byte = 0b1000;
  }

  // Pages represent *allocated* memory.
  // Layout must match VM"s ListPageTablePeripheral: [virt][phys][size][flags]
  type page = struct {
    virtual_address: byte;
    physical_address: byte;
    size: byte;
    flags: flags;
  };

  // Page table is a pointer to memory laid out as [count][page0][page1]...
  // This matches the VM"s expected format for the MMU peripheral.
  // We manage this layout manually since slices have a different format.
  type table = byte;  // Raw pointer to the table memory

  // Helper to get the count from a table
  function table_count(t: * table): byte {
    return <byte>*t;
  }

  // Helper to get a page from a table
  function table_page(t: * table, i: byte): * page {
    // Skip count byte, then offset by i pages
    var base = <unsafe byte>t + 1;
    return <unsafe * page>(base + i * sizeof page);
  }

  // Allocate `size` words of physically contiguous memory from the user
  // pool, rounded up to whole chunks. Returns the physical address, or 0.
  function allocate_physical_memory(size: byte): byte {
    var n = (size + CHUNK_SIZE - 1) / CHUNK_SIZE;
    if (n == 0 || n > user_pool_chunks) {
      log_n("memory: invalid allocation size ", size);
      return 0;
    }

    // First fit.
    var run: byte = 0;
    for (var i: byte = 0; i < user_pool_chunks; i = i + 1) {
      if (chunk_map[unsafe i] != 0) {
        run = 0;
        continue;
      }
      run = run + 1;
      if (run == n) {
        var start = i + 1 - n;
        chunk_map[unsafe start] = n;
        for (var j: byte = start + 1; j <= i; j = j + 1) {
          chunk_map[unsafe j] = CHUNK_CONTINUED;
        }
        user_pool_used = user_pool_used + n;
        var address = user_pool_base + start * CHUNK_SIZE;
        log_n("memory: allocated chunks: ", n);
        log_n("memory: at ", address);
        return address;
      }
    }

    log_n("memory: out of memory; requested words: ", size);
    log_n("memory: chunks in use: ", user_pool_used);
    return 0;
  }

  // Free memory returned by `allocate_physical_memory`. Freeing 0 is a no-op.
  function deallocate_physical_memory(address: byte): void {
    if (address == 0) {
      return;
    }
    var offset = address - user_pool_base;
    var start = offset / CHUNK_SIZE;
    if (address < user_pool_base || offset % CHUNK_SIZE != 0 || start >= user_pool_chunks ||
        chunk_map[unsafe start] == 0 || chunk_map[unsafe start] == CHUNK_CONTINUED) {
      log_n("memory: invalid free: ", address);
      return;
    }
    var n = chunk_map[unsafe start];
    for (var i: byte = 0; i < n; i = i + 1) {
      chunk_map[unsafe start + i] = 0;
    }
    user_pool_used = user_pool_used - n;
    log_n("memory: freed chunks: ", n);
  }

  function allocate_kernel_memory(size: byte): * byte {
    // Use the shared allocator (std::alloc via system::alloc).
    // Returns null on failure.
    var arr = new byte[size];
    if (len arr == 0) {
      return null;
    }
    return &arr[0];
  }

  function create_table(executable_base: byte, executable_size: byte, heap_size: byte, stack_size: byte): * table {
    // Default virtual memory layout; leave some space after the executable
    // unmapped in case we "run off the end"; leave some space between the
    // heap and the stack so we can tell if we run out of space.
    var heap_base = executable_base + executable_size + 0x1000;
    var stack_base = heap_base + heap_size + 0x1000;

    var total_size = executable_size + heap_size + stack_size;

    // Find an available physical location.
    var base = allocate_physical_memory(total_size);
    if (!base) {
      return null;
    }

    // Allocate table memory with room for MAX_PAGES entries.
    // We start with 3 pages (executable, heap, stack) but leave room for more
    // (e.g. framebuffer mapped by DISPLAY_OPEN syscall).
    var page_count: byte = 3;
    var table_size = 1 + MAX_PAGES_PER_PROCESS * sizeof page;
    var t: * table = allocate_kernel_memory(table_size);
    if (!t) {
      deallocate_physical_memory(base);
      return null;
    }

    // Set count
    *t = page_count;

    // Set pages
    // Note: WRITE is included because the executable section also contains
    // initialized globals and data. A proper implementation would have a
    // separate read-only code section and a writable data section.
    *table_page(t, 0) = page {
      virtual_address = executable_base,
      physical_address = base,
      size = executable_size,
      flags = flags::PRESENT | flags::READ | flags::WRITE | flags::EXECUTE,
    };
    *table_page(t, 1) = page {
      virtual_address = heap_base,
      physical_address = base + executable_size,
      size = heap_size,
      flags = flags::PRESENT | flags::READ | flags::WRITE,
    };
    *table_page(t, 2) = page {
      virtual_address = stack_base,
      physical_address = base + executable_size + heap_size,
      size = stack_size,
      flags = flags::PRESENT | flags::READ | flags::WRITE,
    };

    return t;
  }

  function add_page(t: * table, virt: byte, phys: byte, size: byte, f: flags): bool {
    var count = table_count(t);
    if (count >= MAX_PAGES_PER_PROCESS) {
      log("memory: add_page: max pages reached");
      return false;
    }
    *table_page(t, count) = page {
      virtual_address = virt,
      physical_address = phys,
      size = size,
      flags = f,
    };
    *t = count + 1;
    return true;
  }

  // Remove the page mapped at virtual address `virt`. Returns whether a page
  // was removed. Does not free the page's physical memory.
  function remove_page(t: * table, virt: byte): bool {
    var count = table_count(t);
    for (var i: byte = 0; i < count; i = i + 1) {
      if (table_page(t, i)->virtual_address == virt) {
        for (var j: byte = i; j + 1 < count; j = j + 1) {
          *table_page(t, j) = *table_page(t, j + 1);
        }
        *t = count - 1;
        return true;
      }
    }
    return false;
  }

  // Free a table created by `create_table` along with the physical memory
  // backing its executable, heap, and stack pages (one allocation starting
  // at page 0). Other pages (e.g. the framebuffer) are owned elsewhere.
  function destroy_table(t: * table): void {
    if (!t) {
      return;
    }
    if (current_table == t) {
      use_table(null);
    }
    deallocate_physical_memory(table_page(t, 0)->physical_address);
    delete t;
  }

  // The MMU peripheral has a single IO word: the address of the page table.
  // Writing to it triggers the MMU to rebuild its internal page cache.
  // The page table format must be: [count][page0][page1]... where each page is
  // [virtual_address][physical_address][size][flags].
  global mmu_base_address: * byte = null;
  global current_table: * table = null;

  function disable(): void {
    // Setting table to null disables translation.
    use_table(null);
    log("memory: disabled mmu");
  }

  function use_table(t: * table): void {
    current_table = t;
    // Write the table address to the MMU peripheral.
    // This triggers the VM"s MMU to rebuild its page cache.
    *mmu_base_address = <unsafe byte>t;
  }

  function translate(t: * table, p: * byte): * byte {
    return translate_range(t, p, 1, flags::PRESENT);
  }

  // Translate the virtual range [p, p + size) against the given table and
  // return the physical address of `p`, or `null` if the range is not
  // entirely contained in a single page with all of `required` flags set.
  // Each page maps a physically contiguous region, so a range within one
  // page is physically contiguous; ranges spanning pages are rejected.
  // A size of 0 is treated as 1 (the address itself must be mapped).
  function translate_range(t: * table, p: * byte, size: byte, required: flags): * byte {
    if (!t) {
      return null;
    }
    if (size == 0) {
      size = 1;
    }
    var addr = <unsafe byte>p;
    var count = table_count(t);
    for (var i: byte = 0; i < count; i = i + 1) {
      var pg = *table_page(t, i);
      if (addr >= pg.virtual_address && addr - pg.virtual_address < pg.size) {
        var offset = addr - pg.virtual_address;
        // Unsigned comparison; written to avoid overflow in `addr + size`.
        if (size > pg.size - offset) {
          return null;
        }
        if ((pg.flags & required) != required) {
          return null;
        }
        return <unsafe * byte>(pg.physical_address + offset);
      }
    }
    return null;
  }

  function init(): void {
    log("memory: initializing...");

    // User pool starts after kernel reserved space and ends below the
    // kernel boot stack.
    user_pool_base = KERNEL_RESERVED;
    user_pool_chunks = (TOTAL_PHYSICAL_MEMORY - KERNEL_STACK_RESERVED - KERNEL_RESERVED) / CHUNK_SIZE;
    user_pool_used = 0;
    chunk_map = allocate_kernel_memory(user_pool_chunks);
    if (!chunk_map) {
      panic("memory: unable to allocate chunk map");
    }

    // Initialize MMU peripheral
    mmu_base_address = kernel::peripherals::mmu;
    if (!mmu_base_address) {
      panic("memory: mmu not mapped");
    }

    // Start with MMU disabled (no page table)
    use_table(null);

    log("memory: initialized");
  }
}

