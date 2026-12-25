# Quinix Operating System

QOS is a small preemptive operating system written in QLL. It runs isolated user processes,
provides a file system ([QFS](./qfs.md)) and a syscall interface, and includes a simple shell.

## User Programs

This document describes how the kernel loads and starts user programs.

### Overview

User programs are compiled QLL binaries that run in isolated virtual address spaces. The kernel handles memory setup, and the user-mode runtime (`user/entrypoint.qasm`) handles program startup.

### Compilation

User programs are compiled with `--target=user`:

```bash
# Compile (auto-includes shared/*.qll and user/*.qll)
qllc --target=user program.qll -o program.qasm

# Assemble (auto-includes user/entrypoint.qasm and user/support.qasm)
qasm --target=user program.qasm -o program.qbin
```

The `--target=user` flag:
- Auto-includes the standard library (`shared/*.qll`) and usermode support (`user/*.qll`)
- Generates a usermode entrypoint that initializes ONE, runs global init, calls main, and exits via syscall
- Auto-includes `user/entrypoint.qasm` and `user/support.qasm` at assembly time

### Memory Layout

The kernel creates a virtual address space for each process:

```
0x00000 - 0x00FFF  Unmapped (guard page, catches null pointers)
0x01000 - 0x08FFF  Executable (32K words) - code and data
0x09000 - 0x09FFF  Unmapped (guard page)
0x0A000 - 0x19FFF  Heap (64K words) - dynamic allocations
0x1A000 - 0x1AFFF  Unmapped (guard page)
0x1B000 - 0x2AFFF  Stack (64K words) - grows downward
0x40000 - ...      Framebuffer (only after DISPLAY_OPEN)
```

The executable page is readable, writable, and executable (it also holds globals and data);
the heap and stack are readable and writable. A binary larger than the executable page is
rejected by the loader.

### Physical Memory

The kernel itself (code, data, and its heap at 0x20000) lives below 0x30000. Process memory
and framebuffers come from a user pool, managed in 4K-word chunks:

```
0x000000 - 0x02FFFF  Kernel (reserved)
0x030000 - 0x3EFFFF  User pool (process memory and framebuffers)
0x3F0000 - 0x3FFFFF  Kernel boot stack (reserved; grows down from 0x3FFFFF)
```

Each process's executable, heap, and stack are allocated together as one physically contiguous
run of chunks. When a process exits (or is killed), that memory and its page table are freed,
along with its framebuffer if it owns the display.

### Process Startup

When the kernel switches to a new process:

1. **Kernel sets up registers:**
   - `r63` (SP) = top of stack (0x2B000), or just below the args data if there are args
   - `r32` = virtual address of the args data (copied to the top of the stack), or 0
   - `r33` = length of the args data
   - `r34` = virtual address of the heap (0xA000)
   - `IP` = 0x1000 (start of executable)
   - All other registers = 0

2. **User runtime executes** (`user/entrypoint.qasm`):
   - Initializes `r62` (ONE) = 1 (required for QLL calling convention)
   - Stores `r34` into `system::heap_base`, which the user allocator (`user/alloc.qll`) uses
   - Calls `@global::_init` to initialize globals
   - Calls `@global::main` with the args as a `byte[]` slice
   - When main returns, exits via EXIT syscall with return value

3. **Program runs** until it calls `exit` or faults. A fault in a user process prints
   `process: fault at ...` and kills the process. A fault while the kernel itself is running
   prints `kernel fault at ...` and panics.

### Aborts

When a QLL runtime check fails in a user program (for example, an out-of-bounds index), the
compiled code triggers interrupt 0x81 with an error code in `r0`. The kernel prints
`process: abort at ...` with the reason and kills the process.

| `r0` | Reason |
|------|--------|
| 0xe0000000 | null pointer |
| 0xe0000001 | index out of bounds |
| 0xe0000002 | capacity exceeded |

A `halt` instruction, which the compiler never emits for user programs outside the unreachable
end of the entrypoint, stops the whole machine.

### Syscall Interface

User programs communicate with the kernel via interrupt 0x80:

- `r0` = syscall number
- `r1`, `r2`, `r3` = arguments
- Return value placed in `r0`

An invalid syscall number exits the calling process.

Syscalls defined in `user/lib.qll`:

| Syscall | Number | Arguments | Returns |
|---------|--------|-----------|---------|
| EXIT | 0x0 | `r1` = exit code | (does not return) |
| READ | 0x1 | `r1` = handle, `r2` = address of a `byte[]` slice | bytes read, or -1 |
| WRITE | 0x2 | `r1` = handle, `r2` = address of a `byte[]` slice | bytes written, or -1 |
| OPEN | 0x3 | `r1` = address of a path slice, `r2` = mode | handle, or -1 |
| CLOSE | 0x4 | `r1` = handle | 0, or -1 |
| CREATE | 0x5 | `r1` = address of a path slice | 0, or -1 |
| DESTROY | 0x6 | `r1` = address of a path slice | 0, or -1 |
| SPAWN | 0x7 | `r1` = address of a path slice, `r2` = address of an args slice (or 0) | child PID, or -1 |
| YIELD | 0x8 | (none) | 0 |
| DISPLAY_OPEN | 0x9 | see [Display](./display.md#display-syscalls) | 0, or -1 |
| DISPLAY_FLIP | 0xA | (none) | 0, or -1 |
| DISPLAY_CLOSE | 0xB | (none) | 0, or -1 |
| KEY_STATE | 0xC | (none) | special key bitmask |
| KEY_ASCII | 0xD | `r1` = ASCII code | 1 if held, otherwise 0 |
| CLOCK_NOW | 0xE | (none) | milliseconds since VM start |

Notes:

- **Pointers.** Slices are passed by the address of their 3-word descriptor. Every pointer or
  range passed to the kernel (a slice descriptor, the data it points to, a result struct) must
  lie entirely within a single mapped page with the required permissions (readable for data
  the kernel reads, writable for data it writes); otherwise the syscall fails. Paths are
  limited to 64 characters and SPAWN args to 128.
- **Handles.** Handle 0x1 is console output and 0x2 is console input; file handles start at
  0x10. File handles belong to the process that opened them: using another process's handle
  fails. Files a process leaves open are flushed and closed when it exits.
- **Console input.** Reading handle 0x2 blocks the calling process until a line arrives; other
  processes keep running. Characters beyond the length of the buffer are dropped.
- **OPEN modes.** 0 = read; 1 = write (truncates an existing file); 2 = append. Write and append
  create the file if it does not exist. A file that is open for writing cannot be opened again, and
  an open file cannot be opened for writing. `.` and `..` are not valid file names.
- **DESTROY** deletes a file or an empty directory. It refuses non-empty directories, files that
  are open, and the root directory.
- **SPAWN** loads the executable as a child of the caller and schedules it; the parent keeps
  running. The file must have the EXEC flag set (see [QFS](./qfs.md)). When a process exits,
  its children are killed. There is no syscall to wait for a child.

### Shell

The kernel's shell supports `help`, `pwd`, `cd`, `ls`, `cat`, `touch`, `rm`, `mkdir`, `run`,
`verbose`, and `exit`. Paths may be absolute or relative to the current directory, and may use
`.` and `..` (`..` at the root stays at the root). Paths are limited to 64 characters.

### Future: Process Info Block

The kernel currently passes only the heap base (in `r34`); the sizes are fixed. A future enhancement could have the kernel provide full layout information at a known virtual address, allowing user programs to dynamically configure their allocator:

```
0x0F00 - 0x0FFF  Process Info Block
  +0x00: stack_base
  +0x01: stack_size
  +0x02: heap_base
  +0x03: heap_size
```

The user runtime would read these values to initialize SP and configure the heap allocator, rather than relying on hardcoded addresses.
