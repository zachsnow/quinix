import { Address, Immediate, Memory } from "@/lib/types";
import { Instruction, Operation, Register } from "@/vm/instructions";
import { VM } from "@/vm/vm";
import { TextData } from "./assembly";

const PROGRAM_BASE = VM.PROGRAM_ADDR;

/**
 * Disassembles a binary program back to QASM assembly.
 *
 * The assembler lays out a binary as:
 *
 *    code, HALT, HALT, data, HALT, HALT
 *
 * The disassembler walks the code decoding each `constant` together with its
 * immediate, so that an immediate word is never mistaken for an opcode, and
 * finds the first pair of HALTs at instruction positions; that is the
 * code/data boundary. Everything between it and the trailing 2 HALTs is data.
 *
 * Reassembling the output yields an identical binary for any binary the
 * assembler produced.
 */
class Disassembler {
  private readonly words: Uint32Array;
  private codeEnd: number = 0;        // End of user code (before boundary halts)
  private dataStart: number = 0;      // Start of data section (after boundary halts)
  private dataEnd: number = 0;        // End of data section (before trailing halts)

  /**
   * Addresses (absolute) referenced by `constant` instructions in code.
   */
  private readonly referenced: Set<number> = new Set();

  private readonly codeLabels: Map<number, string> = new Map();
  private readonly dataLabels: Map<number, string> = new Map();

  public constructor(words: Uint32Array) {
    this.words = words;
  }

  /**
   * Disassembles the binary and returns QASM text.
   */
  public disassemble(): string {
    this.findSections();
    this.collectLabels();
    return this.emit();
  }

  private isConstant(word: number): boolean {
    return (word >>> 24) === Operation.CONSTANT;
  }

  /**
   * Finds the code, data, and sentinel regions of the binary.
   */
  private findSections(): void {
    const words = this.words;
    const n = words.length;

    // Walk the code, skipping constant immediates, looking for 2 consecutive
    // HALTs at instruction positions.
    let boundary = -1;
    let i = 0;
    while (i < n) {
      const word = words[i];
      if (word === 0 && i + 1 < n && words[i + 1] === 0) {
        boundary = i;
        break;
      }
      if (this.isConstant(word)) {
        if (i + 1 < n) {
          this.referenced.add(words[i + 1]);
        }
        i += 2;
        continue;
      }
      i++;
    }

    if (boundary === -1) {
      // Not an assembler-produced binary; treat everything as code.
      this.codeEnd = n;
      this.dataStart = n;
      this.dataEnd = n;
      return;
    }

    // Trailing sentinels.
    const tail = n >= boundary + 4 && words[n - 1] === 0 && words[n - 2] === 0 ? n - 2 : n;

    // The run of zero words at the boundary consists of user HALTs at the end
    // of code, the 2 boundary sentinels, and any leading zero data words;
    // these produce identical binaries no matter how they are attributed. We
    // prefer the attribution that keeps referenced data addresses as data.
    let runEnd = boundary;
    while (runEnd < n && words[runEnd] === 0) {
      runEnd++;
    }
    let dataStart = Math.min(runEnd, tail);
    for (let j = boundary + 2; j < dataStart; j++) {
      if (this.referenced.has(PROGRAM_BASE + j)) {
        dataStart = j;
        break;
      }
    }
    dataStart = Math.max(dataStart, boundary + 2);

    this.codeEnd = dataStart - 2;
    this.dataStart = dataStart;
    this.dataEnd = Math.max(dataStart, tail);
  }

  /**
   * Assign labels to referenced addresses that fall on an instruction in the
   * code section or on a word in the data section.
   */
  private collectLabels(): void {
    const instructionStarts: Set<number> = new Set();
    for (let i = 0; i < this.codeEnd; i += this.isConstant(this.words[i]) ? 2 : 1) {
      instructionStarts.add(i);
    }
    // A label at the very end of the code.
    if (this.codeEnd < this.dataStart) {
      instructionStarts.add(this.codeEnd);
    }

    const sorted = [...this.referenced].sort((a, b) => a - b);
    for (const addr of sorted) {
      const index = addr - PROGRAM_BASE;
      if (instructionStarts.has(index)) {
        this.codeLabels.set(addr, `@L${this.codeLabels.size}`);
      } else if (index >= this.dataStart && index < this.dataEnd) {
        this.dataLabels.set(addr, `@D${this.dataLabels.size}`);
      }
    }
  }

  /**
   * Decodes the given word as an instruction, if it has a faithful textual
   * representation.
   */
  private decode(word: number): Instruction | undefined {
    const decoded = Instruction.decode(word);
    if (decoded.immediate !== undefined) {
      return undefined;
    }
    const specification = Operation.specifications[decoded.operation];
    const instruction = Instruction.createOperation(
      decoded.operation,
      specification.d ? decoded.dr : undefined,
      specification.s0 ? decoded.sr0 : undefined,
      specification.s1 ? decoded.sr1 : undefined,
    );
    const registers = [instruction.dr, instruction.sr0, instruction.sr1];
    if (registers.some((r) => r !== undefined && r >= Register.REGISTER_COUNT)) {
      return undefined;
    }
    if (instruction.encode() !== word) {
      return undefined;
    }
    return instruction;
  }

  /**
   * Emit the QASM output.
   */
  private emit(): string {
    const lines: string[] = [];
    const words = this.words;

    // Emit code section (excluding boundary halts - assembler will add them)
    let i = 0;
    while (i < this.codeEnd) {
      const addr = PROGRAM_BASE + i;
      const word = words[i];

      const label = this.codeLabels.get(addr);
      if (label) {
        lines.push(this.formatLine(`${label}:`, addr));
      }

      const instruction = this.decode(word);
      if (instruction && instruction.operation === Operation.CONSTANT) {
        const value = words[i + 1] ?? 0;
        const valueStr = this.codeLabels.get(value) ?? this.dataLabels.get(value) ?? Immediate.toString(value);
        lines.push(this.formatLine(`constant ${Register.toString(instruction.dr!)} ${valueStr}`, addr));
        i += 2;
        continue;
      }

      if (instruction) {
        lines.push(this.formatLine(instruction.toString(), addr));
      } else {
        // No textual representation; the output will not reassemble faithfully.
        lines.push(this.formatLine(`; invalid instruction ${Immediate.toString(word)}`, addr));
      }
      i++;
    }
    const endLabel = this.codeLabels.get(PROGRAM_BASE + this.codeEnd);
    if (endLabel) {
      lines.push(this.formatLine(`${endLabel}:`, PROGRAM_BASE + this.codeEnd));
    }

    // Emit data section
    let unreferenced = 0;
    i = this.dataStart;
    while (i < this.dataEnd) {
      const addr = PROGRAM_BASE + i;
      const label = this.dataLabels.get(addr) ?? `@U${unreferenced++}`;

      const stringResult = this.tryParseString(i);
      if (stringResult) {
        const [text, consumed] = stringResult;
        lines.push(this.formatLine(`data ${label} '${TextData.escape(text)}'`, addr));
        i += consumed;
        continue;
      }

      lines.push(this.formatLine(`data ${label} ${Immediate.toString(words[i])}`, addr));
      i++;
    }

    return lines.join("\n") + "\n";
  }

  /**
   * Try to parse a string starting at the given index in the data section.
   * Returns [text, wordsConsumed] or undefined if not a valid string.
   *
   * String literals are stored as Pascal strings: [length][codepoints...]
   */
  private tryParseString(startIndex: number): [string, number] | undefined {
    const length = this.words[startIndex];

    // Sanity check: reasonable string length
    if (length === 0 || length > 10000) {
      return undefined;
    }

    // Check we have enough words
    if (startIndex + 1 + length > this.dataEnd) {
      return undefined;
    }

    // Check all codepoints are printable, and that no label points into
    // the middle of the string.
    const codepoints: number[] = [];
    for (let i = startIndex + 1; i < startIndex + 1 + length; i++) {
      const cp = this.words[i];
      if (!this.isPrintable(cp) || this.dataLabels.has(PROGRAM_BASE + i)) {
        return undefined;
      }
      codepoints.push(cp);
    }

    const text = String.fromCodePoint(...codepoints);
    return [text, 1 + length];
  }

  /**
   * Check if a codepoint is printable (for string detection).
   */
  private isPrintable(cp: number): boolean {
    // Common ASCII printable range
    if (cp >= 0x20 && cp <= 0x7e) {
      return true;
    }
    // Common escape characters
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) { // tab, newline, carriage return
      return true;
    }
    return false;
  }

  /**
   * Format a line with an address comment.
   */
  private formatLine(text: string, addr: number): string {
    const addrComment = Address.toString(addr, 2);
    const padding = Math.max(1, 48 - text.length);
    return text + " ".repeat(padding) + "; " + addrComment;
  }
}

/**
 * Disassemble a binary to QASM.
 */
function disassemble(bytes: Uint8Array): string {
  const memory = Memory.fromBytes(bytes);
  const disassembler = new Disassembler(memory);
  return disassembler.disassemble();
}

export { Disassembler, disassemble };
