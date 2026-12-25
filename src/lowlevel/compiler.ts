import { InternalError, unique, range } from '@/lib/util';
import {
  Directive,
  ConstantDirective, ImmediateConstant, ReferenceConstant,
  DataDirective, ImmediatesData,
  InstructionDirective,
  LabelDirective,

  Reference,
} from '@/assembly/assembly';
import { Register, Instruction, Operation, Immediate } from '@/vm/instructions';
import { Storage, Type, SliceType, ArrayType, PointerType, SLICE_DESCRIPTOR_SIZE } from './types';

/**
 * Thrown when an expression needs more registers than are available. The
 * compiler does not spill, so this is reported to the user; statements
 * attach their location as the error propagates.
 */
class RegisterExhaustionError extends Error {
  public located: boolean = false;

  public constructor(message: string = 'expression too complex: ran out of registers') {
    super(message);
  }
}

class RegisterAllocator {
  private unallocatedCallerSave: Register[];
  private allocatedCallerSave: Register[] = [];
  private unallocatedCalleeSave: Register[];
  private allocatedCalleeSave: Register[] = [];
  private everAllocatedCalleeSave: Register[] = [];

  public constructor() {
    this.unallocatedCalleeSave = Array.from(Compiler.CalleeSaveRegisters);
    this.unallocatedCallerSave = Array.from(Compiler.CallerSaveRegisters);
  }

  /**
   * Returns callee-save registers that have ever been used.
   */
  public get calleeSave(): Register[] {
    this.everAllocatedCalleeSave.sort((a, b) => a - b);
    return unique(this.everAllocatedCalleeSave);
  }

  /**
   * Returns caller-save registers that are currently in use.
   */
  public get callerSave(): Register[] {
    this.allocatedCallerSave.sort((a, b) => a - b);
    return Array.from(this.allocatedCallerSave);
  }

  public get allocated(): Register[] {
    return [...this.allocatedCallerSave, ...this.allocatedCalleeSave];
  }

  /**
   * Allocates and returns a fresh register. For now we'll prefer to allocate
   * out of the caller-save registers.
   */
  public allocate(): Register {
    this.unallocatedCallerSave.sort((a, b) => a - b);
    let r = this.unallocatedCallerSave.shift();
    if (r !== undefined) {
      this.allocatedCallerSave.push(r);
      return r;
    }

    this.unallocatedCalleeSave.sort((a, b) => a - b);
    r = this.unallocatedCalleeSave.shift();
    if (r !== undefined) {
      this.allocatedCalleeSave.push(r);
      this.everAllocatedCalleeSave.push(r);
      return r;
    }

    throw new RegisterExhaustionError();
  }

  /**
   * Deallocates the given register.
   *
   * @param r the register to deallocate.
   */
  public deallocate(r: Register): void {
    let i = this.allocatedCallerSave.indexOf(r);
    if (i >= 0) {
      this.allocatedCallerSave.splice(i, 1);
      this.unallocatedCallerSave.push(r);
      return;
    }

    i = this.allocatedCalleeSave.indexOf(r);
    if (i >= 0) {
      this.allocatedCalleeSave.splice(i, 1);
      this.unallocatedCalleeSave.push(r);
      return;
    }

    throw new InternalError(`${r} not allocated`);
  }
}

type Parameter = {
  identifier: string;
  size: number;
}

type CompilerOptions = {
  /**
   * The interrupt that a failed runtime check triggers, with the error code in
   * `r0`; its handler must not return. When omitted, a failed check halts.
   */
  abortInterrupt?: number;
}

/**
 * The abort interrupt for user programs, which run under an operating system
 * and so shouldn't halt the machine.
 */
const USER_ABORT_INTERRUPT = 0x81;

class Compiler {
  public static readonly NULL_ERROR = 0xe0000000;
  public static readonly BOUNDS_ERROR = 0xe0000001;
  public static readonly CAPACITY_ERROR = 0xe0000002;

  /**
   * Holds the stack pointer.
   */
  public static readonly SP = Register.genericRegisters.length - 1;

  /**
   * Holds the return-to address when calling, and the return value (for integral
   * types) when returning.
   */
  public static readonly RET = Register.R0;

  /**
   * Holds `1`.
   */
  public static readonly ONE = Register.genericRegisters.length - 2;

  /**
   * Generic registers that the compiler treats as "special", and that
   * should not be allocated / used by emitted code except in the relevant way.
   */
  public static readonly ReservedRegisters = [Compiler.RET, Compiler.SP, Compiler.ONE];

  public static readonly CallerSaveRegisters = range(1, Register.GENERIC_REGISTER_COUNT / 2);
  public static readonly CalleeSaveRegisters = range(
    Register.GENERIC_REGISTER_COUNT / 2,
    Register.GENERIC_REGISTER_COUNT - 2,
  );

  /**
   * The default memory allocator; implemented in `lib/system.qll`.
   */
  public static readonly DefaultAllocator = 'global::system::alloc'

  /**
   * The fully qualified identifier for the memory allocator.
   */
  private readonly allocator: string;

  /**
   * The default memory deallocator; implemented in `lib/system.qll`.
   */
  public static readonly DefaultDeallocator = 'global::system::dealloc';

  /**
   * The fully qualified identifier for the memory deallocator.
   */
  private readonly deallocator: string;

  private readonly options: CompilerOptions;

  /**
   * For label generation.
   */
  protected readonly prefix: string;
  private labels: number = 0;

  public readonly registers: RegisterAllocator = new RegisterAllocator();
  private directives: Directive[] = [];
  private staticData: Directive[] = [];

  /**
   * For break statements; currently we don't have "named" breaks.
   */
  private breakReferences: Reference[] = [];
  public get breakReference(): Reference | undefined {
    return this.breakReferences[this.breakReferences.length - 1];
  }

  /**
   * For continue statements.
   */
  private continueReferences: Reference[] = [];
  public get continueReference(): Reference | undefined {
    return this.continueReferences[this.continueReferences.length - 1];
  }

  /**
   * @param prefix the name of the context being compiled -- e.g. a function's name.
   * @param options options that apply to the whole program.
   * @param allocator the custom allocator to use.
   * @param deallocator the custom deallocator to use.
   */
  public constructor(prefix: string, options: CompilerOptions = {}, allocator: string = Compiler.DefaultAllocator, deallocator: string = Compiler.DefaultDeallocator) {
    this.prefix = prefix;
    this.options = options;
    this.allocator = allocator;
    this.deallocator = deallocator;
  }

  /**
   * Evaluate the given `fn` with this compiler extended to include the given
   * break and continue references.
   *
   * @param breakRef the reference to break out to.
   * @param continueRef the reference to continue to.
   * @param fn a function to evaluate in the context of this loop.
   */
  public loop(breakRef: Reference, continueRef: Reference, fn: () => void): void {
    this.breakReferences.push(breakRef);
    this.continueReferences.push(continueRef);
    try {
      fn();
    }
    finally {
      this.breakReferences.pop();
      this.continueReferences.pop();
    }
  }

  /**
   * Generates and returns a fresh identifier in the current compiler context.
   *
   * @param hint a hint to include in the generated label.
   */
  public generateIdentifier(hint?: string): string {
    this.labels += 1;
    hint = hint ? `${hint}_` : '';
    return `${hint}${this.labels}`;
  }

  /**
   * Generates and returns a fresh label in the current compiler context.
   *
   * @param hint a hint to include in the generated label.
   */
  public generateReference(hint?: string): Reference {
    this.labels += 1;
    hint = hint ? `${hint}_` : '';
    return this.createReference(`${hint}${this.labels}`);
  }

  /**
   * Creates a reference with the given name in the current compiler context.
   *
   * @param name the name of the reference
   */
  public createReference(identifier: string): Reference {
    // User identifiers never contain `$`, so created labels cannot clash with
    // them, nor with labels created for a function whose name extends ours
    // (e.g. `f` and `f_for`).
    return new Reference(`${this.prefix}$${identifier}$`);
  }

  /**
   * Emits the given assembly directives.
   *
   * @param directives the assembly directives to emit.
   */
  public emit(directives: Directive[]) {
    this.directives.push(...directives);
  }

  /**
   * Allocates a fresh register.
   */
  public allocateRegister(): Register {
    return this.registers.allocate();
  }

  /**
   * Deallocates a register.
   *
   * @param r the register to deallocate.
   */
  public deallocateRegister(r: Register): void {
    return this.registers.deallocate(r);
  }

  /**
   * Emits the given words as static (read/write) data, returning a reference
   * to the data. Static data is placed after the compiled code.
   *
   * @param values the words of data.
   * @param hint a hint to include in the generated label.
   */
  public emitStaticData(values: number[], hint?: string): Reference {
    const reference = this.generateReference(hint);
    // `data` requires at least one word.
    this.staticData.push(new DataDirective(reference, new ImmediatesData(values.length ? values : [0])));
    return reference;
  }

  /**
   * Returns the emitted code directives.
   */
  public compileCode(): Directive[] {
    return [
      ...this.directives,
    ];
  }

  /**
   * Returns the emitted static data directives.
   */
  public compileStaticData(): Directive[] {
    return [
      ...this.staticData,
    ];
  }

  /**
   * Compile the emitted block.
   */
  public compile(): Directive[] {
    return [
      ...this.compileCode(),
      ...this.compileStaticData(),
    ];
  }

  /**
   * When set, this register holds the saved frame pointer. Used during call
   * argument compilation to allow push-as-you-go without breaking local access.
   */
  protected savedFramePointer: Register | undefined;
  private savedFramePointerRefCount: number = 0;

  /**
   * Saves the frame pointer to a register for use during call argument compilation.
   * Supports nesting via reference counting.
   */
  protected saveFramePointer(): void {
    this.savedFramePointerRefCount++;
    if (this.savedFramePointer === undefined) {
      this.savedFramePointer = this.allocateRegister();
      this.emitPeek(this.savedFramePointer, 'save frame pointer');
    }
  }

  /**
   * Restores the frame pointer after call argument compilation.
   * Only deallocates the register when the last nested call restores.
   */
  protected restoreFramePointer(): void {
    if (this.savedFramePointer === undefined || this.savedFramePointerRefCount === 0) {
      throw new InternalError('frame pointer not saved');
    }
    this.savedFramePointerRefCount--;
    if (this.savedFramePointerRefCount === 0) {
      this.deallocateRegister(this.savedFramePointer);
      this.savedFramePointer = undefined;
    }
  }

  /**
   * Compiles a call to a function using the QLL calling convention. The caller
   * provides a `pushArgs` callback that compiles and pushes arguments onto the
   * stack, returning the total argument size. The target register is deallocated.
   *
   * @param target the register holding the address of the function body.
   * @param pushArgs callback that pushes arguments and returns total arg size.
   */
  public emitCall(target: Register, pushArgs: () => number): Register {
    // Save frame pointer before pushing caller-save registers so it captures
    // the true frame base for local/parameter access during arg compilation.
    this.saveFramePointer();

    // Exclude target (needed for JMP). Exclude savedFp for the outermost call
    // since it will be deallocated before the call; include it for nested calls
    // so it survives the inner call.
    const outermost = this.savedFramePointerRefCount === 1;
    const callerSave = this.registers.callerSave.filter((r) =>
      r !== target && !(outermost && r === this.savedFramePointer)
    );
    callerSave.forEach((r) => {
      this.emitPush(r, 'push caller-save register');
    });

    // Push arguments.
    const argSize = pushArgs();

    // Restore frame pointer.
    this.restoreFramePointer();

    // Emit call.
    const returnToRef = this.generateReference();
    this.emit([
      new ConstantDirective(Compiler.RET, new ReferenceConstant(returnToRef)).comment('set up return address'),
      new InstructionDirective(Instruction.createOperation(Operation.JMP, undefined, target)).comment('call'),
      new LabelDirective(returnToRef).comment('return address'),
    ]);

    // Deallocate target.
    this.deallocateRegister(target);

    // Pop arguments and caller-save registers. RET is a reserved register
    // so its value survives the pops. We allocate dr afterward to avoid
    // conflicting with registers that were deallocated inside the callback
    // but are still in the caller-save set.
    this.emitPopMany(argSize, 'pop arguments');
    callerSave.reverse();
    callerSave.forEach((r) => {
      this.emitPop(r, 'pop caller-save register');
    });

    // Save the return value.
    const dr = this.allocateRegister();
    this.emitMove(dr, Compiler.RET);

    return dr;
  }

  /**
   * Emits a call to the memory allocator; returns the register holding
   * the new pointer.
   *
   * @param sr the register containing the number of bytes to allocate.
   * This register is deallocated after use.
   */
  public emitNew(sr: Register, comment: string = ''): Register {
    const tr = this.allocateRegister();
    this.emit([
      new ConstantDirective(tr, new ReferenceConstant(new Reference(this.allocator))).comment(comment || 'allocator'),
    ]);
    return this.emitCall(tr, () => {
      this.emitPush(sr, 'push argument');
      this.deallocateRegister(sr);
      return 1;
    });
  }

  /**
   * Emits a call to the memory deallocator.
   *
   * @param sr the register containing the pointer to deallocate.
   */
  public emitDelete(sr: Register, comment: string = ''): Register {
    const tr = this.allocateRegister();
    this.emit([
      new ConstantDirective(tr, new ReferenceConstant(new Reference(this.deallocator))).comment(comment || 'deallocator'),
    ]);
    return this.emitCall(tr, () => {
      this.emitPush(sr, 'push argument');
      this.deallocateRegister(sr);
      return 1;
    });
  }

  public emitPush(r: Register, comment: string = ''): void {
    this.emit(this.push(r, comment));
  }

  // SP starts at the top of memory.
  protected push(r: Register, comment: string = ''): Directive[] {
    const directives = [
      new InstructionDirective(Instruction.createOperation(Operation.SUB, Compiler.SP, Compiler.SP, Compiler.ONE)).comment(comment),
      new InstructionDirective(Instruction.createOperation(Operation.STORE, Compiler.SP, r)),
    ];

    return directives;
  }

  /**
   * Stores the most recently pushed stack value in the given register.
   *
   * @param r the register to store to.
   * @param comment optional comment.
   */
  protected emitPeek(r: Register, comment: string = ''): void {
    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, r, Compiler.SP)).comment(comment),
    ]);
  }

  public emitPop(r: Register, comment: string = ''): void {
    this.emit(this.pop(r, comment));
  }

  protected pop(r: Register, comment: string = ''): Directive[] {
    // Pop the stack into the given register.
    return [
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, r, Compiler.SP)).comment(comment),
      new InstructionDirective(Instruction.createOperation(Operation.ADD, Compiler.SP, Compiler.SP, Compiler.ONE)),
    ];
  }

  public emitPopMany(n: number, comment: string = ''): void {
    this.emitIncrement(Compiler.SP, n, comment);
  }

  public emitPushMany(n: number, comment: string = ''): void {
    this.emit(this.pushMany(n, comment));
  }

  protected pushMany(n: number, comment: string = ''): Directive[] {
    if (!n) {
      return [];
    }
    else if (n === 1) {
      return [
        new InstructionDirective(Instruction.createOperation(Operation.SUB, Compiler.SP, Compiler.SP, Compiler.ONE)).comment(comment),
      ];
    }
    else {
      const rn = this.allocateRegister();
      const directives: Directive[] = [
        new ConstantDirective(rn, new ImmediateConstant(n)).comment(comment),
        new InstructionDirective(Instruction.createOperation(Operation.SUB, Compiler.SP, Compiler.SP, rn))
      ];
      this.deallocateRegister(rn);
      return directives;
    }
  }

  /**
   * Emits a `MOV` from `sr` to `dr`. Avoids unnecessary moves.
   *
   * @param dr destination register
   * @param sr source register
   * @param comment optional comment
   */
  public emitMove(dr: Register, sr: Register, comment: string = ''): void {
    if (dr === sr) {
      return;
    }
    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.MOV, dr, sr)).comment(comment),
    ]);
  }

  /**
   * Stores the value in register `sr` into the memory address indicated by `dr` `size`
   * times.
   *
   * @param dr destination register.
   * @param sr source register.
   * @param size the number of bytes to store.
   * @param comment optional comment.
   */
  public emitStaticStore(dr: Register, sr: Register, size: number = 1, comment: string = ''): void {
    if (size < 0) {
      throw new InternalError(`invalid store ${size}`);
    }
    if (size === 0) {
      return;
    }

    // "Unroll" lops of length 1.
    if (size === 1) {
      this.emit([
        new InstructionDirective(Instruction.createOperation(Operation.STORE, dr, sr)).comment(comment),
      ]);
      return;
    }

    // Otherwise emit a loop.
    const cr = this.allocateRegister();
    this.emit([
      new ConstantDirective(cr, new ImmediateConstant(size)),
    ]);
    this.emitDynamicStore(dr, sr, cr, comment);
    this.deallocateRegister(cr);
  }

  /**
   * Stores the value in register `sr` into the memory address indicated by `dr` `cr` times.
   *
   * NOTE: This modifies dr and cr in place (dr will point past the stored data,
   * cr will be 0). Callers that need the original values should save them first.
   *
   * @param dr destination register.
   * @param sr source register.
   * @param cr count register.
   * @param comment optional comment.
   */
  public emitDynamicStore(dr: Register, sr: Register, cr: Register, comment: string = ''): void {
    const loop = this.generateReference('store_loop');
    const end = this.generateReference('store_end');
    const loopR = this.allocateRegister(); // Jump address.
    const endR = this.allocateRegister(); // End address.

    // Initialize and check for zero count.
    this.emit([
      new ConstantDirective(loopR, new ReferenceConstant(loop)).comment(comment),
      new ConstantDirective(endR, new ReferenceConstant(end)),
      // Skip loop if count is zero.
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, cr, endR)),
      // Loop: store value, increment dr, decrement cr, check if done.
      new LabelDirective(loop),
      new InstructionDirective(Instruction.createOperation(Operation.STORE, dr, sr)),
      new InstructionDirective(Instruction.createOperation(Operation.ADD, dr, dr, Compiler.ONE)),
      new InstructionDirective(Instruction.createOperation(Operation.SUB, cr, cr, Compiler.ONE)),
      new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, cr, loopR)),
      new LabelDirective(end),
    ]);

    this.deallocateRegister(loopR);
    this.deallocateRegister(endR);
  }

  /**
   * Copies the value located at the memory address indicated by `sr` into the
   * memory address indicated by `dr`. Used when the number of bytes to copy is
   * statically known.
   *
   * NOTE: For copies of size > 1, this modifies dr and sr in place (they will
   * point past the copied data after the call). Callers that need the original
   * values should save them first.
   *
   * @param dr destination address register.
   * @param sr source address register.
   * @param size the number of bytes to copy.
   * @param comment optional comment.
   */
  public emitStaticCopy(dr: Register, sr: Register, size: number, comment: string = ''): void {
    if (size < 0) {
      throw new InternalError(`invalid copy ${size}`);
    }
    if (size === 0) {
      return;
    }

    // Non-integrals have `size >= 1` (because you can have a 1-byte struct), and must
    // be copied byte by byte. `dr` holds the destination *address*, and `sr` the source address.

    // "Unroll" loops of length 1.
    if (size === 1) {
      const r = this.allocateRegister();
      this.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, r, sr)).comment(comment),
        new InstructionDirective(Instruction.createOperation(Operation.STORE, dr, r)),
      ]);
      this.deallocateRegister(r);
      return;
    }

    // For fun, let's *actually* unroll small loops.
    if (size <= 8) {
      this.emitUnrolledStaticCopy(dr, sr, size, comment);
      return;
    }

    // Otherwise, we'll emit a loop.
    const cr = this.allocateRegister();
    this.emit([
      new ConstantDirective(cr, new ImmediateConstant(size)),
    ]);
    this.emitDynamicCopy(dr, sr, cr, comment);
    this.deallocateRegister(cr);
  }

  /**
   * Copies the value located at the memory address indicated by `sr` into the
   * memory address indicated by `dr`. Used when the number of bytes to copy is
   * only known at runtime.
   *
   * @param dr destination address register.
   * @param sr source address register.
   * @param cr count register.
   * @param comment optional comment.
   */
  /**
   * Dynamic copy that modifies dr, sr, and cr in place.
   * After this call, dr and sr will point past the copied data, and cr will be 0.
   */
  public emitDynamicCopy(dr: Register, sr: Register, cr: Register, comment: string = ''): void {
    const loop = this.generateReference('copy_loop');
    const end = this.generateReference('copy_end');
    const loopR = this.allocateRegister(); // Jump address.
    const endR = this.allocateRegister(); // End address.
    const tr = this.allocateRegister(); // Temporary.

    // Initialize and check for zero count.
    this.emit([
      new ConstantDirective(loopR, new ReferenceConstant(loop)).comment(comment),
      new ConstantDirective(endR, new ReferenceConstant(end)),
      // Skip loop if count is zero.
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, cr, endR)),
      // Loop: copy one word, decrement count, check if done.
      new LabelDirective(loop),
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, tr, sr)),
      new InstructionDirective(Instruction.createOperation(Operation.STORE, dr, tr)),
      new InstructionDirective(Instruction.createOperation(Operation.ADD, dr, dr, Compiler.ONE)),
      new InstructionDirective(Instruction.createOperation(Operation.ADD, sr, sr, Compiler.ONE)),
      new InstructionDirective(Instruction.createOperation(Operation.SUB, cr, cr, Compiler.ONE)),
      new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, cr, loopR)),
      new LabelDirective(end),
    ]);

    this.deallocateRegister(loopR);
    this.deallocateRegister(endR);
    this.deallocateRegister(tr);
  }

  /**
   * Unrolled static copy that modifies dr/sr in place.
   * After this call, dr and sr will point past the copied data (advanced by size).
   */
  private emitUnrolledStaticCopy(dr: Register, sr: Register, size: number, comment: string = ''): void {
    // Only need one temp register for the value being copied.
    const rc = this.allocateRegister();

    for (let i = 0; i < size; i++) {
      this.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, rc, sr)).comment(i === 0 ? comment : `copy word ${i}`),
        new InstructionDirective(Instruction.createOperation(Operation.STORE, dr, rc)),
        // Always advance dr and sr after each word (including the last).
        new InstructionDirective(Instruction.createOperation(Operation.ADD, dr, dr, Compiler.ONE)),
        new InstructionDirective(Instruction.createOperation(Operation.ADD, sr, sr, Compiler.ONE)),
      ]);
    }

    this.deallocateRegister(rc);
  }

  /**
   * Copies the `size` words at the address in `sr` to `cr` consecutive locations
   * starting at the address in `dr`.
   *
   * NOTE: This modifies dr and cr in place (dr will point past the stored data,
   * cr will be 0).
   *
   * @param dr destination address register.
   * @param sr source address register.
   * @param size the number of bytes to copy each time.
   * @param cr count register.
   * @param comment optional comment.
   */
  public emitRepeatedCopy(dr: Register, sr: Register, size: number, cr: Register, comment: string = ''): void {
    const loop = this.generateReference('repeat_loop');
    const end = this.generateReference('repeat_end');
    const si = this.allocateRegister(); // Copy of source address (advanced by each copy).

    this.emitZeroJump(Operation.JZ, cr, end);
    this.emit([
      new LabelDirective(loop),
      new InstructionDirective(Instruction.createOperation(Operation.MOV, si, sr)).comment(comment),
    ]);
    this.emitStaticCopy(dr, si, size);
    if (size === 1) {
      // Single-word copies don't advance the destination.
      this.emitIncrement(dr, 1);
    }
    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.SUB, cr, cr, Compiler.ONE)),
    ]);
    this.emitZeroJump(Operation.JNZ, cr, loop);
    this.emit([
      new LabelDirective(end),
    ]);

    this.deallocateRegister(si);
  }

  /**
   * Emits a reference to the given identifier.
   *
   * @param identifier the identifier to reference.
   * @param storage the storage class of the reference.
   * @param dr the destination register in which to store the reference.
   * @param dereference whether to emit a dereference of the address, too.
   */
  public emitIdentifier(identifier: string, storage: Storage, dr: Register, dereference: boolean): void {
    switch (storage) {
      case 'global': {
        // Global variables live in the code.
        const reference = new Reference(identifier);
        this.emit([
          new ConstantDirective(dr, new ReferenceConstant(reference)).comment(`global address ${reference}`),
        ]);
        if (dereference) {
          this.emit([
            new InstructionDirective(Instruction.createOperation(Operation.LOAD, dr, dr)).comment(`dereference ${reference}`),
          ]);
        }
        return;
      }
      case 'function': {
        // Functions live in the code.
        const reference = new Reference(identifier);
        this.emit([
          new ConstantDirective(dr, new ReferenceConstant(reference)).comment(`function address ${reference}`),
        ]);
        if (dereference) {
          throw new InternalError(`cannot dereference function ${identifier}`);
        }
        return;
      }
      default:
        throw new InternalError(`invalid storage ${storage}`);
    }
  }

  /**
   * Increments the given register by the given constant, ignoring `0` and
   * using `Compiler.ONE` for `1`.
   *
   * @param r the register to increment.
   * @param n the constant value to increment the register by.
   * @param comment optional comment.
   */
  protected increment(r: Register, n: number = 1, comment: string = ''): Directive[] {
    if (n === 0) {
      return [];
    }

    if (n === 1) {
      return [
        new InstructionDirective(Instruction.createOperation(Operation.ADD, r, r, Compiler.ONE)).comment(comment),
      ];
    }

    const sr = this.allocateRegister();
    const directives = [
      new ConstantDirective(sr, new ImmediateConstant(n)),
      new InstructionDirective(Instruction.createOperation(Operation.ADD, r, r, sr)).comment(comment),
    ];
    this.deallocateRegister(sr);
    return directives;
  }

  public emitIncrement(r: Register, n: number = 1, comment: string = ''): void {
    this.emit(this.increment(r, n, comment));
  }

  /**
   * Returns directives that end the program because a runtime check failed.
   *
   * @param r a scratch register.
   * @param code the error code to report in `r0`.
   */
  private abort(r: Register, code: number, comment: string): Directive[] {
    const directives: Directive[] = [
      new ConstantDirective(Compiler.RET, new ImmediateConstant(code)).comment(comment),
    ];
    if (this.options.abortInterrupt === undefined) {
      directives.push(new InstructionDirective(Instruction.createOperation(Operation.HALT)));
    }
    else {
      directives.push(
        new ConstantDirective(r, new ImmediateConstant(this.options.abortInterrupt)),
        new InstructionDirective(Instruction.createOperation(Operation.INT, undefined, r)).comment('abort'),
      );
    }
    return directives;
  }

  public emitNullCheck(r: Register): void {
    const er = this.allocateRegister();
    const endRef = this.generateReference('null_check_end');

    this.emit([
      new ConstantDirective(er, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, r, er)),
      ...this.abort(er, Compiler.NULL_ERROR, 'null error'),
      new LabelDirective(endRef),
    ]);

    this.deallocateRegister(er);
  }

  /**
   * Emits a bounds check.
   *
   * @param ar the register holding the address of the array.
   * @param ir the register holding the index, in elements.
   */
  public emitBoundsCheck(ar: Register, ir: Register, lengthOffset: number = 0): void {
    const sr = this.allocateRegister();
    const er = this.allocateRegister();
    const endRef = this.generateReference('bounds_check_end');

    this.emitMove(sr, ar, 'array/slice address');
    if (lengthOffset > 0) {
      this.emitIncrement(sr, lengthOffset, 'length offset');
    }
    // LT(index, length) returns 1 if index < length (standard semantics)
    // JNZ jumps if condition is 1, so it jumps when index < length (skip bounds error)
    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, sr, sr)).comment('length'),
      new InstructionDirective(Instruction.createOperation(Operation.LT, sr, ir, sr)),
      new ConstantDirective(er, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, sr, er)),
      ...this.abort(er, Compiler.BOUNDS_ERROR, 'bounds error'),
      new LabelDirective(endRef),
    ]);

    this.deallocateRegister(er);
    this.deallocateRegister(sr);
  }

  /**
   * Emits a bounds check against a compile-time constant length.
   * Used for fixed-size arrays where the length is known at compile time.
   *
   * @param ir the register holding the index, in elements.
   * @param length the compile-time length of the array.
   */
  public emitStaticBoundsCheck(ir: Register, length: number): void {
    const sr = this.allocateRegister();
    const er = this.allocateRegister();
    const endRef = this.generateReference('bounds_check_end');

    // LT(index, length) returns 1 if index < length (standard semantics)
    // JNZ jumps if condition is 1, so it jumps when index < length (skip bounds error)
    this.emit([
      new ConstantDirective(sr, new ImmediateConstant(length)).comment(`array length ${length}`),
      new InstructionDirective(Instruction.createOperation(Operation.LT, sr, ir, sr)),
      new ConstantDirective(er, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, sr, er)),
      ...this.abort(er, Compiler.BOUNDS_ERROR, 'bounds error'),
      new LabelDirective(endRef),
    ]);

    this.deallocateRegister(er);
    this.deallocateRegister(sr);
  }

  /**
   * Returns a register whose value is non-zero exactly when the value of the
   * given type held in `r` is truthy. Single-word values are tested directly;
   * slices (whose rvalue is the descriptor address) are tested by their data
   * pointer, which is loaded into a fresh register. Release the result with
   * `releaseTruthTest`.
   *
   * @param r the register holding the value.
   * @param type the type of the value.
   */
  public emitTruthTest(r: Register, type: Type): Register {
    if (!(type.resolve() instanceof SliceType)) {
      return r;
    }
    const tr = this.allocateRegister();
    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, tr, r)).comment('slice pointer for boolean test'),
    ]);
    return tr;
  }

  /**
   * Releases a register returned by `emitTruthTest`.
   */
  public releaseTruthTest(tr: Register, r: Register): void {
    if (tr !== r) {
      this.deallocateRegister(tr);
    }
  }

  /**
   * Emits a jump to `target` when the value of the given type in `r` is
   * falsy (`JZ`) or truthy (`JNZ`). Does not deallocate `r`.
   *
   * @param operation `Operation.JZ` or `Operation.JNZ`.
   * @param r the register holding the value.
   * @param type the type of the value.
   * @param target the reference to jump to.
   */
  public emitBranch(operation: Operation.JZ | Operation.JNZ, r: Register, type: Type, target: Reference): void {
    const tr = this.emitTruthTest(r, type);
    this.emitZeroJump(operation, tr, target);
    this.releaseTruthTest(tr, r);
  }

  /**
   * Emits a jump to `target` when the word in `r` is zero (`JZ`) or non-zero (`JNZ`).
   *
   * @param operation `Operation.JZ` or `Operation.JNZ`.
   * @param r the register to test.
   * @param target the reference to jump to.
   */
  private emitZeroJump(operation: Operation.JZ | Operation.JNZ, r: Register, target: Reference): void {
    const jr = this.allocateRegister();
    this.emit([
      new ConstantDirective(jr, new ReferenceConstant(target)),
      new InstructionDirective(Instruction.createOperation(operation, undefined, r, jr)),
    ]);
    this.deallocateRegister(jr);
  }

  /**
   * Emits an unconditional jump to `target`.
   *
   * @param target the reference to jump to.
   */
  public emitJump(target: Reference): void {
    const jr = this.allocateRegister();
    this.emit([
      new ConstantDirective(jr, new ReferenceConstant(target)),
      new InstructionDirective(Instruction.createOperation(Operation.JMP, undefined, jr)),
    ]);
    this.deallocateRegister(jr);
  }

  /**
   * Emits a check that `lr <= hr` (unsigned), halting with a bounds error
   * otherwise. Used for slice expressions `a[lo:hi]`.
   *
   * @param lr the register holding the lower value.
   * @param hr the register holding the upper value.
   */
  public emitOrderCheck(lr: Register, hr: Register, comment: string = ''): void {
    const tr = this.allocateRegister();
    const er = this.allocateRegister();
    const endRef = this.generateReference('order_check_end');

    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.GT, tr, lr, hr)).comment(comment),
      new ConstantDirective(er, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, tr, er)),
      ...this.abort(er, Compiler.BOUNDS_ERROR, 'bounds error'),
      new LabelDirective(endRef),
    ]);

    this.deallocateRegister(er);
    this.deallocateRegister(tr);
  }

  /**
   * Emits a check that the new length for an array fits within
   * the array's capacity.
   *
   * @param ar the register holding the address of the array.
   * @param lr the register holding the new length, in elements.
   */
  public emitCapacityCheck(ar: Register, lr: Register): void {
    const endRef = this.generateReference('capacity_check_end');

    const cr = this.allocateRegister();
    const er = this.allocateRegister();

    this.emit([
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, cr, ar)).comment('load capacity'),
      new InstructionDirective(Instruction.createOperation(Operation.GT, cr, lr, cr)).comment('compare new len with capacity'),
      new ConstantDirective(er, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, cr, er)).comment('skip error if new_len <= capacity'),
      ...this.abort(er, Compiler.CAPACITY_ERROR, 'capacity error'),
      new LabelDirective(endRef),
    ]);

    this.deallocateRegister(cr);
    this.deallocateRegister(er);
  }

  /**
   * Emits code to convert a value from one type to another, if needed.
   * Default implementation performs no conversion.
   * Subclasses can override to implement type-specific conversions.
   *
   * @param sourceReg Register containing the source value. May be deallocated.
   * @param sourceType The type of the source value.
   * @param destType The desired destination type.
   * @returns Register containing the converted value (may be the same as sourceReg if no conversion needed).
   */
  public emitConversion(sourceReg: Register, sourceType: Type, destType: Type): Register {
    // Default: no conversion
    return sourceReg;
  }
}

abstract class StorageCompiler extends Compiler {
  public abstract allocateStorage(identifier: string, size: number): void;

  /**
   * Emits code to convert an array to a slice descriptor.
   * Array layout: [data...]
   * Slice layout: [pointer][length][capacity]
   *
   * @param arrayReg Register containing the array address. Deallocated after use.
   * @param length The compile-time length of the array.
   * @returns Register containing the address of a new slice descriptor.
   */
  public emitArrayToSlice(arrayReg: Register, length: number): Register {
    // Allocate temporary storage for slice descriptor.
    const tempId = this.generateIdentifier('slice_temp');
    this.allocateStorage(tempId, SLICE_DESCRIPTOR_SIZE);

    const sliceReg = this.allocateRegister();
    this.emitIdentifier(tempId, 'local', sliceReg, false);

    // Store pointer: array address directly (no length header).
    this.emitStaticStore(sliceReg, arrayReg, 1, 'slice.pointer');

    // Use compile-time length for slice length and capacity.
    const lenReg = this.allocateRegister();
    this.emit([
      new ConstantDirective(lenReg, new ImmediateConstant(length)).comment(`array length ${length}`),
    ]);

    this.emitIncrement(sliceReg, 1);
    this.emitStaticStore(sliceReg, lenReg, 1, 'slice.length');
    this.emitIncrement(sliceReg, 1);
    this.emitStaticStore(sliceReg, lenReg, 1, 'slice.capacity');
    this.deallocateRegister(lenReg);

    // Reset slice register to point to start of descriptor.
    this.emitIdentifier(tempId, 'local', sliceReg, false);

    // Deallocate the original array register.
    this.deallocateRegister(arrayReg);

    return sliceReg;
  }

  /**
   * Emits code to convert a pointer to an array to a slice descriptor.
   *
   * @param ptrReg Register containing pointer to array.
   * @param length The compile-time length of the array.
   * @returns Register containing the address of a new slice descriptor.
   */
  public emitPointerToArrayToSlice(ptrReg: Register, length: number): Register {
    return this.emitArrayToSlice(ptrReg, length);
  }

  /**
   * Emits code to convert a value from one type to another, if needed.
   * Handles all supported implicit conversions.
   *
   * @param sourceReg Register containing the source value. May be deallocated.
   * @param sourceType The type of the source value.
   * @param destType The desired destination type.
   * @returns Register containing the converted value (may be the same as sourceReg if no conversion needed).
   */
  public emitConversion(sourceReg: Register, sourceType: Type, destType: Type): Register {
    // If either type is undefined or missing, no conversion can be done
    if (!sourceType || !destType) {
      return sourceReg;
    }

    const cSource = sourceType.resolve();
    const cDest = destType.resolve();

    // T[N] → T[] (array to slice)
    if (cDest instanceof SliceType && cSource instanceof ArrayType) {
      return this.emitArrayToSlice(sourceReg, cSource.length);
    }

    // * T[N] → T[] (pointer to array to slice)
    if (cDest instanceof SliceType && cSource instanceof PointerType) {
      const deref = cSource.dereference().resolve();
      if (deref instanceof ArrayType) {
        return this.emitPointerToArrayToSlice(sourceReg, deref.length);
      }
    }

    // No conversion needed - return original register
    return sourceReg;
  }
}

/**
 * A compiler for global initializer expressions; temporary storage is allocated in a
 * special store.
 */
class GlobalCompiler extends StorageCompiler {
  private temporaryStorage: number = 0;
  private temporaries: { [identifier: string]: number } = {};
  private temporaryReference: Reference;

  public constructor(identifier: string, options: CompilerOptions = {}) {
    super(identifier, options);

    this.temporaryReference = this.generateReference('temporary');
  }

  public allocateStorage(identifier: string, size: number = 1): void {
    this.temporaries[identifier] = this.temporaryStorage;
    this.temporaryStorage += size;
  }

  public emitIdentifier(identifier: string, storage: Storage, dr: Register, dereference: boolean): void {
    switch (storage) {
      case 'parameter': {
        throw new InternalError(`invalid parameter identifier ${identifier}`);
      }
      case 'local': {
        // Locals live in our temporary storage area.
        let location = this.temporaries[identifier];
        if (location !== undefined) {
          const tr = this.allocateRegister();
          this.emit([
            new ConstantDirective(tr, new ReferenceConstant(this.temporaryReference)),
            new ConstantDirective(dr, new ImmediateConstant(location)).comment(`temporary address ${identifier}`),
            new InstructionDirective(Instruction.createOperation(Operation.ADD, dr, tr, dr)),
          ]);
          if (dereference) {
            this.emit([
              new InstructionDirective(Instruction.createOperation(Operation.LOAD, dr, dr)).comment(`dereference ${identifier}`),
            ]);
          }
          this.deallocateRegister(tr);
          return;
        }
        throw new InternalError(`invalid local identifier ${identifier}`);
      }
      case 'global':
      case 'function':
        return super.emitIdentifier(identifier, storage, dr, dereference);
    }
  }

  public compileData(): Directive[] {
    const directives = this.compileStaticData();
    if (this.temporaryStorage) {
      directives.push(new DataDirective(this.temporaryReference, new ImmediatesData(new Array(this.temporaryStorage).fill(0))));
    }
    return directives;
  }

  public compile(): Directive[] {
    return [...this.compileCode(), ...this.compileData()];
  }
}

/**
 * A compiler for functions; understands storage for locals and how to reference them,
 * returns, and how to build function prologues and epilogues.
 */
class FunctionCompiler extends StorageCompiler {
  protected localStorage: number = 0;
  private locals: { [identifier: string]: number } = {};

  private readonly parameterStorage: number = 0;
  private parameters: { [identifier: string]: number } = {};

  public constructor(identifier: string, parameters: Parameter[], options: CompilerOptions = {}) {
    super(identifier, options);

    // Find location of parameters.
    //
    // Example: Point, byte, Point:
    // p.y
    // p.x
    // b
    // p.y
    // p.x
    // ret
    this.parameterStorage = parameters.reduce((size, parameter) => parameter.size + size, 0);
    let parameterOffset = 0;
    parameters.forEach((parameter) => {
      parameterOffset += parameter.size;
      this.parameters[parameter.identifier] = this.parameterStorage - parameterOffset;
    });
  }

  /**
   * Allocates storage for the given identifier in the current compiler context.
   *
   * @param identifier the identifer to name this storage location.
   * @param size the number of bytes to allocate.
   */
  public allocateStorage(identifier: string, size: number = 1): void {
    this.localStorage += size;
    this.locals[identifier] = this.localStorage;
  }

  /**
   * Emits code to load the frame pointer into the given register.
   * Uses the saved frame pointer if available, otherwise peeks at SP.
   */
  private emitFramePointer(r: Register, comment: string): void {
    if (this.savedFramePointer !== undefined) {
      this.emitMove(r, this.savedFramePointer, comment);
    } else {
      this.emitPeek(r, comment);
    }
  }

  /**
   * Emits a reference to the given identifier.
   *
   * @param identifier the identifier to reference
   * @param storage the storage class of the reference
   * @param dr the destination register in which to store the reference
   * @param dereference whether to emit a dereference of the address, too.
   */
  public emitIdentifier(identifier: string, storage: Storage, dr: Register, dereference: boolean): void {
    switch (storage) {
      case 'parameter': {
        // Parameters live on the stack, at the beginning of the stack frame, so we
        // add the parameter offset to the stack frame's base address to find the address
        // of the parameter.
        let location = this.parameters[identifier];
        if (location !== undefined) {
          // The offset must take into account the stack frame address and the return address.
          const offset = location + 1;

          const sfr = this.allocateRegister();
          this.emitFramePointer(sfr, 'stack frame address');
          this.emit([
            new ConstantDirective(dr, new ImmediateConstant(offset)).comment(`argument address ${identifier}`),
            new InstructionDirective(Instruction.createOperation(Operation.ADD, dr, sfr, dr)),
          ]);
          this.deallocateRegister(sfr);

          if (dereference) {
            this.emit([
              new InstructionDirective(Instruction.createOperation(Operation.LOAD, dr, dr)).comment(`dereference ${identifier}`),
            ]);
          }
          return;
        }
        throw new InternalError(`invalid parameter identifier ${identifier}`);
      }
      case 'local': {
        // Locals live on the stack, after the arguments, callee-save registers, and return address.
        let location = this.locals[identifier];
        if (location !== undefined) {
          if (location === 1) {
            this.emitFramePointer(dr, 'stack frame address');
            this.emit([
              new InstructionDirective(Instruction.createOperation(Operation.SUB, dr, dr, Compiler.ONE)).comment(`local address ${identifier}`),
            ]);
          }
          else {
            const sfr = this.allocateRegister();
            this.emitFramePointer(sfr, 'stack frame address');
            this.emit([
              new ConstantDirective(dr, new ImmediateConstant(location)).comment(`local address ${identifier}`),
              new InstructionDirective(Instruction.createOperation(Operation.SUB, dr, sfr, dr)),
            ]);
            this.deallocateRegister(sfr);
          }
          if (dereference) {
            this.emit([
              new InstructionDirective(Instruction.createOperation(Operation.LOAD, dr, dr)).comment(`dereference ${identifier}`),
            ]);
          }
          return;
        }
        throw new InternalError(`invalid local identifier ${identifier}`);
      }
      case 'global':
      case 'function':
        return super.emitIdentifier(identifier, storage, dr, dereference);
      default:
        throw new InternalError(`invalid storage ${storage}`);
    }
  }

  /**
   * Emits a return from the function being compiled.
   *
   * @param sr the register containing the return value.
   */
  public emitReturn(sr: Register): void {
    const r = this.allocateRegister();
    const returnRef = this.createReference('return');
    this.emitMove(Compiler.RET, sr);
    this.emit([
      new ConstantDirective(r, new ReferenceConstant(returnRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JMP, undefined, r)),
    ]);
    this.deallocateRegister(r);
  }

  protected prologue(): Directive[] {
    const storeCalleeSaveRegisters: Directive[] = [];
    const calleeSave = this.registers.calleeSave;
    calleeSave.forEach((r) => {
      storeCalleeSaveRegisters.push(...this.push(r, 'push callee-save register'));
    });

    const r = this.allocateRegister();

    const directives = [
      new LabelDirective(this.createReference('start')), // Just a nicety.

      // Save the return-to address.
      ...this.push(Compiler.RET, 'push return address'),

      new InstructionDirective(Instruction.createOperation(Operation.MOV, r, Compiler.SP)).comment('frame start'),

      // Allocate storage.
      ...this.pushMany(this.localStorage, 'allocate local storage'),

      // Callee save.
      ...storeCalleeSaveRegisters,
    ];

    directives.push(...this.push(r, 'push frame start'));

    this.deallocateRegister(r);
    return directives;
  }

  protected epilogue(): Directive[] {
    const r = this.allocateRegister();

    // At the return label SP points at the saved frame start, directly
    // below the callee-save registers (pushed in ascending order).
    const restoreCalleeSaveRegisters: Directive[] = [];
    const calleeSave = this.registers.calleeSave;
    if (calleeSave.length) {
      restoreCalleeSaveRegisters.push(...this.pop(r, 'pop frame start'));
      [...calleeSave].reverse().forEach((cr) => {
        restoreCalleeSaveRegisters.push(...this.pop(cr, 'pop callee-save register'));
      });
      restoreCalleeSaveRegisters.push(
        new InstructionDirective(Instruction.createOperation(Operation.MOV, Compiler.SP, r)).comment('restore sp'),
      );
    }
    else {
      restoreCalleeSaveRegisters.push(
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, Compiler.SP, Compiler.SP)).comment('restore sp'),
      );
    }

    const directives: Directive[] = [
      // This is the label that return statements within the function jump to.
      new LabelDirective(this.createReference('return')),

      // Restore callee-save registers and deallocate storage (callee-save area,
      // temporary storage, local storage).
      ...restoreCalleeSaveRegisters,

      // Recover return-to address.
      ...this.pop(r, 'pop return address'),

      // Return.
      new InstructionDirective(Instruction.createOperation(Operation.JMP, undefined, r)).comment('return'),

      // Just a nicety.
      new LabelDirective(this.createReference('end')), // Just a nicety.
    ];

    this.deallocateRegister(r);

    return directives;
  }

  public compile(reference?: Reference): Directive[] {
    if (this.registers.allocated.length) {
      throw new InternalError(`${this.prefix}: leaked registers ${this.registers.allocated.join(', ')}`);
    }
    return [
      new LabelDirective(reference || new Reference(this.prefix)),
      ...this.prologue(),
      ...this.compileCode(),
      ...this.epilogue(),
      ...this.compileStaticData(),
    ];
  }
}

class InterruptCompiler extends FunctionCompiler {
  protected prologue(): Directive[] {
    const r = this.allocateRegister();

    const directives = [
      new LabelDirective(this.createReference('start_interrupt_handler')), // Just a nicety.

      new InstructionDirective(Instruction.createOperation(Operation.MOV, r, Compiler.SP)).comment('frame start'),

      // Allocate storage.
      ...this.pushMany(this.localStorage, 'allocate local storage'),
    ];

    directives.push(...this.push(r, 'push frame start'));

    this.deallocateRegister(r);
    return directives;
  }

  protected epilogue(): Directive[] {
    const r = this.allocateRegister();
    const directives: Directive[] = [
      // This is the label that return statements within the function jump to.
      new LabelDirective(this.createReference('return')),

      // Deallocate storage; this deallocates all callee save registers, temporary storage,
      // local storage.
      new InstructionDirective(Instruction.createOperation(Operation.LOAD, Compiler.SP, Compiler.SP)).comment('restore sp'),

      // Return.
      new ConstantDirective(r, new ImmediateConstant(0)),
      new InstructionDirective(Instruction.createOperation(Operation.INT, undefined, r)).comment('interrupt return'),

      // Just a nicety.
      new LabelDirective(this.createReference('end_interrupt_handler')), // Just a nicety.
    ];

    this.deallocateRegister(r);

    return directives;
  }
}

export {
  USER_ABORT_INTERRUPT,
  Compiler, StorageCompiler, InterruptCompiler, FunctionCompiler, GlobalCompiler, RegisterAllocator, RegisterExhaustionError,
}
export type { CompilerOptions };
