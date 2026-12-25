import { Memory } from "@/lib/types";
import {
  AccessFlags,
  IdentityMMU,
  ListPageTablePeripheral,
  TwoLevelPageTablePeripheral,
} from "./mmu";
import type { PeripheralMapping } from "./peripherals";
import { VM } from "./vm";

describe("MMU", () => {
  test("translation is disabled again when the VM is rerun", async () => {
    const mmuBase = 0x300;
    const vm = new VM({ size: 0x2000, cycles: 100 });

    // Point the MMU at an empty page table at 0x1800, and enable it by
    // returning from an interrupt to a halt.
    const program = new Uint32Array(0x20);
    program.set([
      0x05010000, mmuBase, // constant r1 mmuBase
      0x05020000, 0x1800,  // constant r2 0x1800
      0x03010200,          // store r1 r2
      0x05030000, 0x42,    // constant r3 0x42 (the saved ip)
      0x05040000, 0x1010,  // constant r4 0x1010
      0x03030400,          // store r3 r4
      0x01000000,          // int r0
    ]);
    await expect(vm.run(program)).rejects.toThrow(/not executable/);

    // Address 0x1000 would not be executable were the MMU still enabled.
    await expect(vm.run(Uint32Array.from([0]))).resolves.toBe(0);
  });

  test("a page table that runs past the end of memory is truncated", () => {
    const memory = new Memory(0x400);
    const view = memory.createView(0x200, 0x100);
    const mmu = new ListPageTablePeripheral(memory);
    mmu.map(new VM(), { base: 0x100, peripheral: mmu, view });
    memory[0x3f0] = 0xffffffff;
    memory.set([0x5000, 0x0, 0x100, AccessFlags.Present | AccessFlags.Read], 0x3f1);
    view[0] = 0x3f0;
    mmu.notify(0);
    mmu.enable();
    expect(mmu.translate(0x5001, AccessFlags.Read)).toBe(0x1);
    // Every requested flag is required.
    expect(mmu.translate(0x5001, AccessFlags.Read | AccessFlags.Write)).toBeUndefined();
  });

  test("VM.translate uses the current MMU without faulting", async () => {
    const size = 0x10000;
    const vm = new VM({ size, enableMmu: true, mmuPages: 2 });
    await vm.run(Uint32Array.from([0x00000000])); // halt

    // Identity mapping over physical memory; unmapped beyond it.
    expect(vm.translate(0x1234)).toBe(0x1234);
    expect(vm.translate(0x1234, AccessFlags.Execute)).toBe(0x1234);
    expect(vm.translate(size + 5)).toBeUndefined();
  });

  describe("identity", () => {
    test("enabled", () => {
      const mmu = new IdentityMMU();
      mmu.enable();
      expect(mmu.translate(0x100, AccessFlags.Execute)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Write)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Read)).toBe(0x100);
    });

    test('disabled"', () => {
      const mmu = new IdentityMMU();
      mmu.disable();
      expect(mmu.translate(0x100, AccessFlags.Execute)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Write)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Read)).toBe(0x100);
    });
  });

  describe("simple list-based page table", () => {
    function create(size: number = 0x200) {
      const memory = new Memory(size);
      memory.fill(0);

      const view = memory.createView(size / 2, size / 2);
      return {
        memory,
        view,
      };
    }

    test("disabled", () => {
      const { memory, view } = create();
      const mmu = new ListPageTablePeripheral(memory);
      mmu.disable();

      expect(mmu.translate(0x100, AccessFlags.Execute)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Write)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Read)).toBe(0x100);
    });

    test("unmapped", () => {
      const { memory, view } = create();
      const mmu = new ListPageTablePeripheral(memory);
      mmu.enable();

      // No mapping.
      view[0] = 0x0;

      expect(mmu.translate(0x100, AccessFlags.Execute)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Write)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Read)).toBe(0x100);
    });

    test("simple mapping", () => {
      const { memory, view } = create(0x2000);
      const mmu = new ListPageTablePeripheral(memory);
      const vm = new VM();
      const mapping: PeripheralMapping = {
        base: 0x100,
        peripheral: mmu,
        view: view,
      };
      mmu.map(vm, mapping);
      mmu.enable();

      // Simple mapping:
      memory[0x10] = 2;
      memory[0x11] = 0x500;
      memory[0x12] = 0x700;
      memory[0x13] = 0x100;
      memory[0x14] = AccessFlags.Present | AccessFlags.Read;

      memory[0x15] = 0x600;
      memory[0x16] = 0x400;
      memory[0x17] = 0x100;
      memory[0x18] =
        AccessFlags.Present | AccessFlags.Read | AccessFlags.Execute;

      view[0] = 0x10;
      mmu.notify(0);

      expect(mmu.translate(0x505, AccessFlags.Read)).toBe(0x705);
      expect(mmu.translate(0x505, AccessFlags.Execute)).toBe(undefined);
      expect(mmu.translate(0x606, AccessFlags.Read)).toBe(0x406);
      expect(mmu.translate(0x606, AccessFlags.Execute)).toBe(0x406);
      expect(mmu.translate(0x606, AccessFlags.Write)).toBe(undefined);
    });

    function createMapped() {
      const { memory, view } = create(0x2000);
      const mmu = new ListPageTablePeripheral(memory);
      mmu.map(new VM(), { base: 0x100, peripheral: mmu, view });
      mmu.enable();
      return { memory, view, mmu };
    }

    test("pages without the Present flag are not mapped", () => {
      const { memory, view, mmu } = createMapped();
      memory[0x10] = 1;
      memory[0x11] = 0x500;
      memory[0x12] = 0x700;
      memory[0x13] = 0x100;
      memory[0x14] = AccessFlags.Read | AccessFlags.Write;
      view[0] = 0x10;
      mmu.notify(0);

      expect(mmu.translate(0x505, AccessFlags.Read)).toBeUndefined();
      expect(mmu.translate(0x505, AccessFlags.Write)).toBeUndefined();
    });

    test("notify discards the cached page", () => {
      const { memory, view, mmu } = createMapped();
      memory[0x10] = 1;
      memory[0x11] = 0x500;
      memory[0x12] = 0x700;
      memory[0x13] = 0x100;
      memory[0x14] = AccessFlags.Present | AccessFlags.Read;
      view[0] = 0x10;
      mmu.notify(0);
      expect(mmu.translate(0x505, AccessFlags.Read)).toBe(0x705);

      // Switch to a table that maps the same virtual page elsewhere.
      memory[0x20] = 1;
      memory[0x21] = 0x500;
      memory[0x22] = 0x900;
      memory[0x23] = 0x100;
      memory[0x24] = AccessFlags.Present | AccessFlags.Read;
      view[0] = 0x20;
      mmu.notify(0);
      expect(mmu.translate(0x505, AccessFlags.Read)).toBe(0x905);
    });
  });

  describe("2-level page table", () => {
    function create(size: number = 0x200) {
      const memory = new Memory(size);
      memory.fill(0);

      const view = memory.createView(size / 2, size / 2);
      return {
        memory,
        view,
      };
    }

    test("disabled", () => {
      const { memory, view } = create();
      const mmu = new TwoLevelPageTablePeripheral(memory);
      mmu.disable();

      expect(mmu.translate(0x100, AccessFlags.Execute)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Write)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Read)).toBe(0x100);
    });

    test("unmapped", () => {
      const { memory, view } = create();
      const mmu = new TwoLevelPageTablePeripheral(memory);
      mmu.enable();

      // No mapping.
      view[0] = 0x0;

      expect(mmu.translate(0x100, AccessFlags.Execute)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Write)).toBe(0x100);
      expect(mmu.translate(0x100, AccessFlags.Read)).toBe(0x100);
    });

    test("simple mapping", () => {
      const { memory, view } = create(0x2000);
      const mmu = new TwoLevelPageTablePeripheral(memory);
      const vm = new VM();
      const mapping: PeripheralMapping = {
        base: 0x100,
        peripheral: mmu,
        view: view,
      };
      mmu.map(vm, mapping);
      mmu.enable();

      // Simple mapping:
      view[0] = 0x10;
      mmu.notify(0);

      // Table 1.
      memory[0x10] = (0x12 << 4) | AccessFlags.Present | AccessFlags.Read;
      memory[0x11] = (0x13 << 4) | AccessFlags.Present | AccessFlags.Read;

      // Table 2.
      memory[0x12] = (0x1 << 12) | AccessFlags.Present | AccessFlags.Read; // Map low addresses high.
      memory[0x13] = (0x0 << 12) | AccessFlags.Present | AccessFlags.Read; // Map high addresses low.

      // Set values.
      memory[0x20] = 0x42;
      memory[0x1020] = 0x24;

      // Low addresses map high.
      expect(mmu.translate(0x0020, AccessFlags.Read)).toBe(0x1020);
      mmu.reset();
      expect(memory[mmu.translate(0x0020, AccessFlags.Read)!]).toBe(0x24);
      mmu.reset();
      expect(mmu.translate(0x0020, AccessFlags.Write)).toBeUndefined();
      mmu.reset();

      // High addresses map low.
      expect(mmu.translate(0x1020, AccessFlags.Read)).toBe(0x20);
      mmu.reset();
      expect(memory[mmu.translate(0x1020, AccessFlags.Read)!]).toBe(0x42);
      mmu.reset();
      expect(mmu.translate(0x1020, AccessFlags.Write)).toBeUndefined();
      mmu.reset();
    });

    test("cached and uncached translations agree (high physical pages)", () => {
      const { memory, view } = create(0x2000);
      const mmu = new TwoLevelPageTablePeripheral(memory);
      mmu.map(new VM(), { base: 0x100, peripheral: mmu, view });
      mmu.enable();
      view[0] = 0x10;
      mmu.notify(0);

      // L1[0] -> L2 at 0x400; L2[3] -> physical page 0xC0123000, with
      // garbage in the unused bits 4-11.
      memory[0x10] = ((0x400 << 4) | AccessFlags.Present | AccessFlags.Read | AccessFlags.Write) >>> 0;
      memory[0x403] = (0xC0123000 | 0xC00 | AccessFlags.Present | AccessFlags.Read | AccessFlags.Write) >>> 0;

      // No reset between translations: the second uses the cache.
      expect(mmu.translate(0x3456, AccessFlags.Read)).toBe(0xC0123456);
      expect(mmu.translate(0x3456, AccessFlags.Read)).toBe(0xC0123456);
      expect(mmu.translate(0x3010, AccessFlags.Write)).toBe(0xC0123010);
      expect(mmu.translate(0x3010, AccessFlags.Execute)).toBeUndefined();
    });

    test("cached translations honor level-1 flags", () => {
      const { memory, view } = create(0x2000);
      const mmu = new TwoLevelPageTablePeripheral(memory);
      mmu.map(new VM(), { base: 0x100, peripheral: mmu, view });
      mmu.enable();
      view[0] = 0x10;
      mmu.notify(0);

      // L1 allows only reads; L2 allows reads and writes.
      memory[0x10] = (0x400 << 4) | AccessFlags.Present | AccessFlags.Read;
      memory[0x401] = (0x5000 | AccessFlags.Present | AccessFlags.Read | AccessFlags.Write) >>> 0;

      expect(mmu.translate(0x1004, AccessFlags.Read)).toBe(0x5004);
      expect(mmu.translate(0x1004, AccessFlags.Write)).toBeUndefined();
    });
  });
});
