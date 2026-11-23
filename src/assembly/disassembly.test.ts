/**
 * Disassembler tests.
 * Tests round-trip: assemble → binary → disassemble → reassemble → same binary.
 */

import { AssemblyProgram } from '@/assembly/assembly';
import { Disassembler } from '@/assembly/disassembly';
import { compileQLLToBinary } from '@test/helpers';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(import.meta.dir, '../..');

function assemble(source: string): Uint32Array {
  const program = AssemblyProgram.parse(source, 'test.qasm');
  const [messages, binary] = program.assemble();
  if (!binary) {
    throw new Error(`Assembly failed: ${messages.errors.map(e => e.text).join(', ')}`);
  }
  return binary.encode();
}

function roundTrip(source: string): { original: Uint32Array; reassembled: Uint32Array; disassembled: string } {
  const original = assemble(source);
  const disassembler = new Disassembler(original);
  const disassembled = disassembler.disassemble();
  const reassembled = assemble(disassembled);
  return { original, reassembled, disassembled };
}

describe('Disassembler', () => {
  test('disassembles halt', () => {
    const binary = assemble('halt');
    const disassembler = new Disassembler(binary);
    const output = disassembler.disassemble();
    expect(output).toContain('halt');
  });

  test('disassembles arithmetic', () => {
    const binary = assemble('add r0 r1 r2');
    const disassembler = new Disassembler(binary);
    const output = disassembler.disassemble();
    expect(output).toContain('add');
    expect(output).toContain('r0');
    expect(output).toContain('r1');
    expect(output).toContain('r2');
  });

  test('disassembles constant with immediate', () => {
    const source = 'constant r0 0x0000002a\nhalt';
    const binary = assemble(source);
    const disassembler = new Disassembler(binary);
    const output = disassembler.disassemble();
    expect(output).toContain('constant');
    expect(output).toContain('r0');
    expect(output).toContain('0x0000002a');
  });

  test('disassembles data section with string', () => {
    const source = "data @msg 'Hello'\nconstant r0 @msg\nhalt";
    const binary = assemble(source);
    const disassembler = new Disassembler(binary);
    const output = disassembler.disassemble();
    expect(output).toContain('Hello');
  });
});

describe('Disassembler: round-trip', () => {
  test('simple halt', () => {
    const { original, reassembled } = roundTrip('halt');
    expect(reassembled).toEqual(original);
  });

  test('arithmetic instructions', () => {
    const source = [
      'constant r1 0x0000000a',
      'constant r2 0x00000014',
      'add r0 r1 r2',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('branch with label in register', () => {
    const source = [
      'constant r0 0x00000001',
      'constant r1 @skip',
      'jnz r0 r1',
      'constant r2 0x000000ff',
      '@skip:',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('multiple instructions', () => {
    const source = [
      'constant r1 0x00000005',
      'constant r2 0x00000003',
      'add r0 r1 r2',
      'sub r3 r1 r2',
      'mul r4 r1 r2',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('data section with string literal', () => {
    const source = "data @msg 'Hi!'\nconstant r0 @msg\nhalt";
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('load and store', () => {
    const source = [
      'constant r0 0x00002000',
      'constant r1 0x0000002a',
      'store r0 r1',
      'load r2 r0',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('comparison and conditional jump', () => {
    const source = [
      'constant r1 0x0000000a',
      'constant r2 0x0000000a',
      'eq r0 r1 r2',
      'constant r3 @fail',
      'jz r0 r3',
      'constant r0 0x00000001',
      'halt',
      '@fail:',
      'constant r0 0x00000000',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('relative jump instructions', () => {
    const source = [
      'constant r0 0x00000003',
      'rjmp r0',
      'constant r1 0x000000ff',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('relative conditional jump instructions', () => {
    const source = [
      'constant r0 0x00000001',
      'constant r1 0x00000002',
      'rjnz r0 r1',
      'halt',
    ].join('\n');
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('zero immediate followed by halt mid-program', () => {
    const source = [
      'constant r0 0x0',
      'halt',
      '@foo:',
      'constant r1 @foo',
      'add r1 r1 r1',
      'jmp r1',
    ].join('\n');
    const { original, reassembled, disassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
    expect(disassembled).toContain('add r1 r1 r1');
    expect(disassembled).toContain('jmp r1');
  });

  test('trailing zero data words', () => {
    const source = 'constant r0 @x\nhalt\ndata @x 0 0';
    const { original, reassembled, disassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
    expect(disassembled).toMatch(/constant r0 @D0/);
    expect(disassembled).toMatch(/data @D0 0x00000000/);
  });

  test('leading zero data word after code ending in halt', () => {
    const source = 'constant r0 @x\nconstant r1 @y\nhalt\ndata @x 0\ndata @y 7';
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('strings with tabs, carriage returns and quotes', () => {
    const source = "data @s 'a\\tb\\r\\n\\'c\\\\'\nconstant r0 @s\nhalt";
    const { original, reassembled, disassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
    expect(disassembled).toContain("'a\\tb\\r\\n\\'c\\\\'");
  });

  test('label at end of code', () => {
    const source = 'constant r0 @end\njmp r0\n@end:\ndata @x 0x5';
    const { original, reassembled } = roundTrip(source);
    expect(reassembled).toEqual(original);
  });

  test('QASM examples and tests round-trip', () => {
    const files = [
      ...['examples/assembly', 'tests/qasm'].flatMap((dir) =>
        fs.readdirSync(path.join(ROOT, dir))
          .filter((f) => f.endsWith('.qasm'))
          .map((f) => path.join(ROOT, dir, f))
      ),
    ];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const { original, reassembled } = roundTrip(fs.readFileSync(file, 'utf-8'));
      expect(reassembled).toEqual(original);
    }
  });

  test('compiled QLL round-trips', () => {
    const result = compileQLLToBinary(`
      global zero: byte = 0;
      global zeros: byte[3] = [0, 0, 0];
      global s: byte[] = "tab\\tline\\nnext";
      function main(): byte {
        zeros[1] = zero;
        return len s + zeros[1];
      }
    `, { includeAllocator: true });
    expect(result.errors).toEqual([]);
    const original = result.binary!;
    const reassembled = assemble(new Disassembler(original).disassemble());
    expect(reassembled).toEqual(original);
  });
});
