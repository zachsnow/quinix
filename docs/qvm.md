# Quinix Virtual Machine

The Quinix Virtual Machine (QVM) is a 32-bit virtual machine that executes binary programs compiled from [QASM](./qasm.md).

## Architecture Overview

The VM consists of several components:

- **CPU** - Executes instructions (see [QPU](./qpu.md))
- **Memory** - Linear address space of configurable size (default 4MB)
- **MMU** - Virtual-to-physical address translation with page protection
- **Peripherals** - Hardware devices mapped via DMA

## Memory Layout

The VM's physical memory is organized with reserved regions at low addresses:

```
0x0000 - 0x007F  Interrupt table
0x0080 - 0x00FF  Identity page table (only with `enableMmu`; max 31 pages)
0x0100 - 0x01FF  Interrupt handler code
0x0200 - 0x02FF  Peripheral table
0x0300 - 0x0FFF  Peripheral memory
0x1000 - ...     Program load address
```

### Interrupt Table (0x0000)

| Offset | Field | Description |
|--------|-------|-------------|
| 0x00 | enabled | Interrupts enabled flag (0 = disabled, 1 = enabled) |
| 0x01 | entries_addr | Address of handler entries table |
| 0x02 | registers[0..64] | Saved `r0`...`r63` (0x02-0x41) and `ip` (0x42) during interrupt |
| 0x43 | fault_reason | Reason for the most recent fault (see [Fault Handling](#fault-handling)) |
| 0x44 | count | Highest interrupt number that may be dispatched (not the number of handlers) |
| 0x45+ | entries[] | Handler addresses, indexed by interrupt number; `entries_addr` holds 0x45 |

An interrupt numbered above `count` faults with `INVALID_INTERRUPT`; an entry of 0x0 means the
interrupt is not mapped, and it is ignored.

### Peripheral Table (0x0200)

| Offset | Field | Description |
|--------|-------|-------------|
| 0x00 | count | Number of mapped peripherals |
| 0x01+ | entries[] | Pairs of (identifier, base_address) |

## Boot Sequence

1. **Zero memory** - All memory cleared, MMU disabled
2. **Map peripherals** - Peripherals assigned contiguous memory regions starting at 0x0300
3. **Map interrupts** - Interrupt handlers written to 0x0100+, entries table populated
4. **Load program** - Binary loaded at 0x1000
5. **Start execution** - IP set to 0x1000, execution begins

## Interrupt Handling

When an interrupt occurs:

1. Interrupts are disabled (enabled = 0)
2. MMU is disabled (physical addressing)
3. All registers saved to interrupt table
4. IP jumps to handler address

When returning from an interrupt (interrupt 0x0):

1. Registers restored from interrupt table
2. MMU re-enabled
3. Interrupts re-enabled
4. Execution resumes at saved IP

### Reserved Interrupts

| Interrupt | Name | Description |
|-----------|------|-------------|
| 0x0 | RETURN | Return from interrupt handler |
| 0x1 | FAULT | Memory fault or invalid operation |

### Fault Handling

Faults trigger interrupt 0x1, and the reason is written to the interrupt table at 0x43:

| Reason | Name | Description |
|--------|------|-------------|
| 0x01 | INVALID_INSTRUCTION | Unknown opcode, or a register field above `ip` (64) in a field the instruction uses |
| 0x02 | UNIMPLEMENTED_INSTRUCTION | Opcode is valid but not implemented |
| 0x03 | MEMORY_FAULT | Address not mapped with the required access flags |
| 0x04 | OUT_OF_BOUNDS | Physical address beyond the end of memory |
| 0x05 | INVALID_INTERRUPT | Interrupt above `count`, or an interrupt return to `ip` 0 |
| 0x06 | PRIVILEGED_INSTRUCTION | `halt` while address translation is active |

Faults are not masked when interrupts are disabled. If a fault occurs while handling another interrupt, the fault handler replaces the current handler. A double fault (fault during fault handling) terminates the VM. If no fault handler is mapped, the VM terminates with an "unhandled fault" error.

## Memory Management Unit

The MMU translates virtual addresses to physical addresses with access protection. See [QPU Peripherals](./qpu.md#mmu-peripherals) for MMU peripheral documentation.

### Access Flags

| Flag | Bit | Description |
|------|-----|-------------|
| Present | 0x1 | Page is mapped |
| Read | 0x2 | Page is readable |
| Write | 0x4 | Page is writable |
| Execute | 0x8 | Page is executable |

Memory accesses that violate page permissions trigger a fault.

The default MMU is the [list page table](./qpu.md#list-page-table-0x80000002). It reads the page table only when the table's base address is written, so a program that edits a table in place must write the base address again for the change to take effect. Entries without the Present flag are not mapped. While the base address is 0x0 (and inside interrupt handlers) addresses are not translated.

## Execution

The VM executes in a loop:

1. Fetch instruction at IP (virtual address)
2. Translate IP through MMU with Execute flag
3. Decode and execute instruction
4. Advance IP (unless jump/interrupt)
5. Every `peripheralFrequency` instructions, tick cycle-based peripherals and yield to allow async operations

The `wait` instruction halts the CPU until an interrupt is dispatched; when the handler returns, execution continues at the instruction after `wait`. An interrupt that arrives while interrupts are disabled is ignored and does not wake the CPU. Cycle-based peripherals (timer, clock) continue to advance during WAIT: on each idle iteration the VM advances virtual time by `peripheralFrequency` cycles, ticks peripherals, and yields, until an interrupt is dispatched. The `cycles` limit applies to these idle cycles, too.

The VM halts when:
- `halt` instruction executes (returns r0), unless it faults because address translation is active
- A fault occurs with no fault handler mapped ("unhandled fault"), or a double fault occurs
- Maximum cycle count exceeded

## Peripheral System

Peripherals are memory-mapped devices. Each peripheral reserves:
- **IO bytes** - Writes trigger `notify()` on the peripheral
- **Shared bytes** - Regular memory for data exchange

See [QPU Peripherals](./qpu.md#peripherals) for details on individual peripherals.

## Statistics

The VM tracks execution statistics:
- `cycles` - Total instructions executed
- `steps` - Number of step batches (at peripheral frequency)
- `interruptsHandled` - Interrupts successfully dispatched
- `interruptsIgnored` - Interrupts blocked (disabled or unmapped)

## Configuration

| Option | Default | Description |
|--------|---------|-------------|
| size | 0x400000 (4MB) | Physical memory size |
| peripheralFrequency | 10000 | Instructions between async yields |
| cycles | unlimited | Maximum cycles before termination |
| enableMmu | false | Enable the MMU at start with an identity page table at 0x80 |
| mmuPages | 1 | Number of identity pages (max 31) |

## Debugging

The VM supports:
- **Breakpoints** - Execute/read/write breakpoints on virtual addresses (ignored without a debugger)
- **Watchpoints** - Callbacks on physical address range access
- **Debugger factory** - Pluggable interactive debugger support
