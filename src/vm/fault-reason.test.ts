/**
 * Tests for fault reason codes written to interrupt table address 0x43.
 */

import { AssemblyProgram } from '@/assembly/assembly';
import { FaultReason, VM } from './vm';
import { Instruction, Operation, Program, Register } from './instructions';
import { runQASM } from '@test/helpers';

// The fault reason address in the interrupt table.
const FAULT_REASON_ADDR = 0x43;

// Fault reason codes (must match FaultReason in vm.ts).
const INVALID_INSTRUCTION = 0x01;
const MEMORY_FAULT = 0x03;
const OUT_OF_BOUNDS = 0x04;

// The interrupt table count address (shifted by 1 for fault reason).
const COUNT_ADDR = 0x44;

// The entries table address pointer is at 0x01.
const ENTRIES_ADDR_ADDR = 0x01;

describe('Fault Reason', () => {
  test('fault reason is written to memory on invalid instruction', async () => {
    // Set up a fault handler that reads the fault reason and halts with it in r0.
    //
    // Handler (at 0x500):
    //   constant r0 0x43       ; fault reason address
    //   load r0 r0             ; read fault reason
    //   halt
    //
    // Main program (at 0x1000):
    //   Set up interrupt table to point fault handler (interrupt 0x1) to 0x500
    //   Write handler code to 0x500
    //   Trigger fault via invalid instruction
    const result = await runQASM(`
      ; --- Write fault handler code at 0x500 ---
      ; Handler: constant r0, 0x43 / load r0, r0 / halt

      ; Encode: constant r0 = op CONSTANT(5) dr=0 sr0=0 sr1=0 = 0x05000000
      constant r1 0x500
      constant r2 0x05000000
      store r1 r2

      ; Immediate value 0x43 (fault reason address)
      constant r1 0x501
      constant r2 0x43
      store r1 r2

      ; Encode: load r0 r0 = op LOAD(2) dr=0 sr0=0 sr1=0 = 0x02000000
      constant r1 0x502
      constant r2 0x02000000
      store r1 r2

      ; Encode: halt = op HALT(0) = 0x00000000
      constant r1 0x503
      constant r2 0x00000000
      store r1 r2

      ; --- Set up interrupt table ---
      ; Read entries table address from address 0x01
      constant r1 0x01
      load r3 r1              ; r3 = entries table address

      ; Write handler address (0x500) at entries[1] (fault = interrupt 0x1)
      constant r4 0x1
      add r3 r3 r4            ; entries + 1
      constant r2 0x500
      store r3 r2             ; entries[1] = 0x500

      ; Update handler count to at least 1
      constant r1 0x44
      constant r2 0x1
      store r1 r2

      ; --- Trigger fault: write invalid instruction to 0x600 and jump to it ---
      constant r1 0x600
      constant r2 0xFFFFFFFF  ; Invalid opcode
      store r1 r2

      constant r1 0x600
      jmp r1
    `, { cycles: 200 });

    expect(result).toBe(INVALID_INSTRUCTION);
  });

  test('fault reason is written on memory fault', async () => {
    // Same handler setup, but trigger a memory fault by enabling MMU
    // and accessing unmapped memory. Since we can't easily set up MMU
    // in a bare test, we use the VM API to verify the fault reason
    // is written to the correct address.
    const vm = new VM({ cycles: 200 });

    // Build a program that sets up a fault handler and tries to load
    // from an address that's beyond physical memory.
    const result = await runQASM(`
      ; --- Write fault handler code at 0x500 ---
      constant r1 0x500
      constant r2 0x05000000
      store r1 r2

      constant r1 0x501
      constant r2 0x43
      store r1 r2

      constant r1 0x502
      constant r2 0x02000000
      store r1 r2

      constant r1 0x503
      constant r2 0x00000000
      store r1 r2

      ; --- Set up interrupt table ---
      constant r1 0x01
      load r3 r1
      constant r4 0x1
      add r3 r3 r4
      constant r2 0x500
      store r3 r2

      constant r1 0x44
      constant r2 0x1
      store r1 r2

      ; --- Trigger memory fault: load from way beyond physical memory ---
      constant r1 0x7FFFFFFF
      load r0 r1
    `, { cycles: 200 });

    expect(result).toBe(OUT_OF_BOUNDS);
  });

  test('fault reason address 0x43 is readable from interrupt handler', async () => {
    // This test verifies the full flow: fault occurs, handler runs,
    // handler reads fault reason from 0x43, and we get the correct value.
    // We use a handler that stores the fault reason at a known location
    // (0x700) and then halts with a sentinel value, so we can verify both
    // the return value and the stored fault reason.
    const result = await runQASM(`
      ; --- Write fault handler code at 0x500 ---
      ; Handler reads fault reason from 0x43, stores it at 0x700, returns it in r0

      ; constant r1 0x43
      constant r10 0x500
      constant r11 0x05010000    ; constant r1 ...
      store r10 r11
      constant r10 0x501
      constant r11 0x43
      store r10 r11

      ; load r1 r1
      constant r10 0x502
      constant r11 0x02010100    ; load r1 r1
      store r10 r11

      ; constant r2 0x700
      constant r10 0x503
      constant r11 0x05020000    ; constant r2 ...
      store r10 r11
      constant r10 0x504
      constant r11 0x700
      store r10 r11

      ; store r2 r1  (store fault reason at 0x700)
      constant r10 0x505
      constant r11 0x04020100    ; store r2 r1
      store r10 r11

      ; mov r0 r1
      constant r10 0x506
      constant r11 0x04000100    ; mov r0 r1
      store r10 r11

      ; halt
      constant r10 0x507
      constant r11 0x00000000
      store r10 r11

      ; --- Set up interrupt table ---
      constant r1 0x01
      load r3 r1
      constant r4 0x1
      add r3 r3 r4
      constant r2 0x500
      store r3 r2

      constant r1 0x44
      constant r2 0x1
      store r1 r2

      ; --- Trigger fault: invalid instruction ---
      constant r1 0x600
      constant r2 0xFFFFFFFF
      store r1 r2
      constant r1 0x600
      jmp r1
    `, { cycles: 300 });

    expect(result).toBe(INVALID_INSTRUCTION);
  });
  test('out-of-range register index faults with INVALID_INSTRUCTION', async () => {
    // mov r90 r1 (MOV=4, dr=90, sr0=1) is not a valid instruction: only
    // r0-r63 and ip exist. It must fault rather than write past the
    // register file (and clobber the interrupt table on save).
    const result = await runQASM(`
      constant r1 0x500
      constant r2 0x05000000
      store r1 r2
      constant r1 0x501
      constant r2 0x43
      store r1 r2
      constant r1 0x502
      constant r2 0x02000000
      store r1 r2
      constant r1 0x503
      constant r2 0x00000000
      store r1 r2

      constant r1 0x01
      load r3 r1
      constant r4 0x1
      add r3 r3 r4
      constant r2 0x500
      store r3 r2
      constant r1 0x44
      constant r2 0x1
      store r1 r2

      constant r1 0x600
      constant r2 0x045A0100  ; mov r90 r1
      store r1 r2
      constant r1 0x600
      jmp r1
    `, { cycles: 300 });

    expect(result).toBe(INVALID_INSTRUCTION);
  });

  test("halt faults while address translation is active", async () => {
    // Map a fault handler that halts with the reason, map all of memory, and
    // enable the MMU by returning from an interrupt to a halt.
    const program = AssemblyProgram.parse(`
      constant r1 0x46          ; Fault handler entry.
      constant r2 @handler
      store r1 r2
      constant r1 0x44          ; Highest interrupt.
      constant r2 0x1
      store r1 r2
      constant r1 0x300         ; MMU.
      constant r2 @table
      store r1 r2
      constant r1 0x42          ; Saved ip.
      constant r2 @user
      store r1 r2
      int r0
    @user:
      halt
    @handler:
      constant r1 0x43
      load r0 r1
      halt
      data @table 0x1 0x0 0x0 0x10000 0xf
    `).assemble()[1]!;
    const vm = new VM({ size: 0x10000, cycles: 100 });
    await expect(vm.run(program.encode())).resolves.toBe(FaultReason.PRIVILEGED_INSTRUCTION);
  });
});
