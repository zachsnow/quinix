import { Memory } from "./types";

describe("Base types", () => {
  describe("Memory", () => {
    test("from string", () => {
      const string = "Hi, \ud83c\udf55!";
      const memory = Memory.fromString(string);
      expect(memory.length).toBe(6);
      expect(memory[0]).toBe(72);
      expect(memory[4]).toBe(127829);
      expect(memory[5]).toBe(33);
    });

    test("fromBytes rejects lengths that are not a multiple of 4", () => {
      expect(() => Memory.fromBytes(new Uint8Array(5))).toThrow("multiple of 4");
    });

    test("fromBytes copies unaligned bytes", () => {
      const bytes = new Uint8Array([0xff, 1, 0, 0, 0, 2, 0, 0, 0]);
      const memory = Memory.fromBytes(bytes.subarray(1));
      expect(Array.from(memory)).toEqual([1, 2]);
    });

    test("toBytes returns only the view", () => {
      const memory = new Memory(4);
      memory[2] = 0x04030201;
      const view = memory.createView(2, 1);
      expect(Array.from(view.toBytes())).toEqual([1, 2, 3, 4]);
    });
  });
});
