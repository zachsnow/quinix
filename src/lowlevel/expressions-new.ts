import { ConstantDirective, ImmediateConstant, InstructionDirective, LabelDirective, ReferenceConstant } from '@/assembly/assembly';
import { Instruction, Operation, Register } from '@/vm/instructions';
import { InternalError, writeOnce } from '@/lib/util';
import { Compiler, StorageCompiler } from './compiler';
import { TypeTable } from './tables';
import { KindChecker, TypeChecker } from './typechecker';
import { ArrayType, PointerType, SliceType, SLICE_DESCRIPTOR_SIZE, Type } from './types';
import { Expression } from './expressions-base';
import { IntLiteralExpression } from './expressions-primary';

///////////////////////////////////////////////////////////////////////
// Heap allocation expressions (`new`).
// See `expressions-base.ts` for the register naming convention.
///////////////////////////////////////////////////////////////////////
class NewExpression extends Expression {
  /**
   * When we construct a new expression for a named type, e.g.
   * `new state` where `type state = byte[32]`, we don't realize
   * that we are constructing a new array expression at parse time.
   * So, construct it at type-checking time and forward subsequent
   * calls to it.
   */
  private newArrayExpression?: NewArrayExpression;

  public constructor(
    /**
     * The type object being allocated; a pointer to this type
     * is returned by the expression.
     */
    private readonly type: Type,

    /**
     * Optional initialization expression.
     */
    private readonly expression?: Expression,

    /**
     * If this new expression actually represents a new[] expression,
     * we must forward the ellipsis value as well.
     */
    private readonly ellipsis: boolean = false,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): Expression {
    if (this.newArrayExpression) {
      return this.newArrayExpression.substitute(typeTable);
    }
    return new NewExpression(
      this.type.substitute(typeTable),
      this.expression ? this.expression.substitute(typeTable) : undefined,
      this.ellipsis,
    ).at(this.location);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    this.type.kindcheck(context, new KindChecker());

    const cType = this.type.resolve();
    if (cType instanceof ArrayType) {
      // This should have been constructed as a new array expression, but we couldn't
      // see that at parse time (e.g., `new T` where T is a type alias for an array).
      this.newArrayExpression = new NewArrayExpression(
        this.type,
        new IntLiteralExpression(cType.length),
        this.expression,
        this.ellipsis,
      ).at(this.location);

      return this.newArrayExpression.typecheck(context);
    }

    // Unexpected ...
    if (this.ellipsis) {
      this.error(context, `expected array type, actual ${this.type}`);
    }

    // If we've given the expression an initializer, typecheck it. Pass the
    // type contextually.
    if (this.expression) {
      const type = this.expression.typecheck(context, this.type);

      if (!this.type.isEqualTo(type)) {
        this.error(context, `expected ${this.type}, actual ${type}`);
      }
    }

    return new PointerType(this.type);
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    if (this.newArrayExpression) {
      return this.newArrayExpression.compile(compiler, lvalue);
    }

    // Allocate storage for the single object.
    const sr = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(sr, new ImmediateConstant(this.type.size)).comment('new size'),
    ]);
    const dr = compiler.emitNew(sr);

    // If allocation failed, skip initialization and return null.
    const endRef = compiler.generateReference('new_end');
    const endR = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(endR, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, dr, endR)).comment('allocation failed'),
    ]);
    compiler.deallocateRegister(endR);

    // Initialize storage; now `dr` is a pointer to our new memory.
    let er;
    let isZero = false;
    if (this.expression) {
      // Compile the initialization expression.
      er = this.expression.compile(compiler);
    }
    else {
      // Use 0 as the initialization expression.
      er = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(er, new ImmediateConstant(0)),
      ]);
      isZero = true;
    }

    // Write to the destination.
    // Note: both emitStaticStore (for size > 1) and emitStaticCopy modify dr,
    // so we save and restore it to return the correct pointer.
    if (this.type.size > 1) {
      const savedDr = compiler.allocateRegister();
      compiler.emitMove(savedDr, dr, 'save new pointer');
      if (this.type.integral || isZero) {
        compiler.emitStaticStore(dr, er, this.type.size, 'initialize integral new');
      }
      else {
        compiler.emitStaticCopy(dr, er, this.type.size, 'initialize new');
      }
      compiler.emitMove(dr, savedDr);
      compiler.deallocateRegister(savedDr);
    }
    else {
      // Size == 1: emitStaticStore doesn't modify dr.
      compiler.emitStaticStore(dr, er, 1, 'initialize new');
    }

    compiler.deallocateRegister(er);

    compiler.emit([
      new LabelDirective(endRef),
    ]);

    return dr;
  }

  public toString() {
    if (this.newArrayExpression) {
      return this.newArrayExpression.toString();
    }
    if (this.expression) {
      return `new ${this.type} = ${this.expression}`;
    }
    return `new ${this.type}`;
  }
}

class NewArrayExpression extends Expression {
  /**
   * The type of the elements of the array.
   */
  private elementType!: Type;

  public constructor(
    /**
     * The type of the expression itself.
     */
    private readonly type: Type,

    /**
     * An expression evaluating to the size of the array to be allocated.
     */
    private readonly size: Expression,
    /**
     * The initializer expression for the newly allocated memory.
     */
    private readonly expression: Expression | undefined,

    /**
     * Whether the initializing expression should be treated as the
     * value to initialize the entire array to (when `false`), or each
     * element to (when `true`).
     */
    private readonly ellipsis: boolean = false,
  ) {
    super();
    this.type = type;
    this.size = size;
    this.expression = expression;
    this.ellipsis = ellipsis;
  }

  public substitute(typeTable: TypeTable): Expression {
    return new NewArrayExpression(
      this.type.substitute(typeTable),
      this.size.substitute(typeTable),
      this.expression ? this.expression.substitute(typeTable) : undefined,
      this.ellipsis,
    ).at(this.location);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    this.type.kindcheck(context, new KindChecker());

    // This type must be a slice (T[]).
    const cType = this.type.resolve();
    if (!(cType instanceof SliceType)) {
      this.error(context, `new array expected slice type, actual ${this.type}`);
      return Type.Error;
    }
    this.elementType = cType.index();

    // Size should be a number.
    const sizeType = this.size.typecheck(context);
    if (!sizeType.isInteger) {
      this.error(context, `new array size expected integer type, actual ${sizeType}`);
    }

    // If we've given the expression an initializer, typecheck it. Pass the
    // type contextually so that we can easily allocate arrays.
    if (this.expression) {
      if (this.ellipsis) {
        const type = this.expression.typecheck(context, this.elementType);
        if (!type.isEqualTo(this.elementType)) {
          this.error(context, `new array initializer expected ${this.elementType}, actual ${type}`);
        }
      }
      else {
        // The initializer is copied element-wise, so it must be an array
        // of the element type.
        const type = this.expression.typecheck(context, this.type);
        const cInitType = type.resolve();
        if (!(cInitType instanceof ArrayType) || !cInitType.index().isEqualTo(this.elementType)) {
          this.error(context, `new array initializer expected ${this.elementType}[N], actual ${type}`);
        }
        else {
          const size = this.size.constant();
          if (size !== undefined && size > cInitType.length) {
            this.error(context, `new array initializer expected at least ${size} elements, actual ${cInitType.length}`);
          }
        }
      }
    }

    // `new T[n]` returns a slice T[] pointing to heap-allocated memory.
    // The slice carries the runtime length, which is essential when n is not a constant.
    return new SliceType(this.elementType);
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    // We need StorageCompiler to allocate the slice descriptor on stack.
    if (!(compiler instanceof StorageCompiler)) {
      throw new InternalError(`new[] requires StorageCompiler`);
    }

    // Compute the count (number of elements).
    const cr = this.size.compile(compiler); // Count.

    // Compute heap allocation size: count * element_size (no length header).
    const sr = compiler.allocateRegister(); // Storage size in words.
    if (this.elementType.size > 1) {
      const mr = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(mr, new ImmediateConstant(this.elementType.size)).comment('new[]: element size'),
        new InstructionDirective(Instruction.createOperation(Operation.MUL, sr, cr, mr)).comment('new[]: data size'),
      ]);
      compiler.deallocateRegister(mr);
    }
    else {
      compiler.emitMove(sr, cr, 'new[]: data size');
    }

    // Allocate the heap storage.
    // Note: emitNew deallocates sr, so we need a fresh register for the size afterward.
    const hr = compiler.emitNew(sr, 'new[]');

    // Recompute size in a fresh register since emitNew deallocated sr.
    const sizeReg = compiler.allocateRegister();
    if (this.elementType.size > 1) {
      const mr = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(mr, new ImmediateConstant(this.elementType.size)).comment('new[]: element size (recompute)'),
        new InstructionDirective(Instruction.createOperation(Operation.MUL, sizeReg, cr, mr)).comment('new[]: data size (recompute)'),
      ]);
      compiler.deallocateRegister(mr);
    }
    else {
      compiler.emitMove(sizeReg, cr, 'new[]: data size (recompute)');
    }

    // Allocate stack storage for the slice descriptor.
    const sliceId = compiler.generateIdentifier('new_slice');
    compiler.allocateStorage(sliceId, SLICE_DESCRIPTOR_SIZE);
    const sliceR = compiler.allocateRegister();
    compiler.emitIdentifier(sliceId, 'local', sliceR, false);

    // Handle allocation failure: if hr is null, create a null slice.
    const endRef = compiler.generateReference('new_end');
    const initRef = compiler.generateReference('new_init');
    const endR = compiler.allocateRegister();
    const initR = compiler.allocateRegister();
    const zeroR = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(zeroR, new ImmediateConstant(0)),
      new ConstantDirective(endR, new ReferenceConstant(endRef)),
      new ConstantDirective(initR, new ReferenceConstant(initRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, hr, initR)),
      // Allocation failed: create null slice (all zeros).
    ]);
    compiler.emitStaticStore(sliceR, zeroR, SLICE_DESCRIPTOR_SIZE, 'null slice');
    compiler.emit([
      new InstructionDirective(Instruction.createOperation(Operation.JMP, undefined, endR)),
      new LabelDirective(initRef),
    ]);
    compiler.deallocateRegister(endR);
    compiler.deallocateRegister(initR);

    // Initialize the data.
    let er;
    let isZero = false;
    if (this.expression) {
      er = this.expression.compile(compiler);
    }
    else {
      er = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(er, new ImmediateConstant(0)),
      ]);
      isZero = true;
    }

    // Save hr before initialization operations that may clobber it.
    // We need the original pointer for the slice descriptor.
    const savedHr = compiler.allocateRegister();
    compiler.emitMove(savedHr, hr, 'save heap pointer');

    // Ellipsis means we are using the value represented by `er` multiple times.
    if (this.ellipsis || isZero) {
      if (this.elementType.integral || isZero) {
        compiler.emitDynamicStore(hr, er, sizeReg, 'new[]: zero initialize');
      }
      else {
        this.compileStructuralEllipsis(compiler, hr, er, cr);
      }
      compiler.deallocateRegister(er);
    }
    else {
      // `er` is a pointer to an array (source for initialization).
      // Array layout: [elem0][elem1]... (no length header)
      // Copy sizeReg bytes from source to destination.
      compiler.emitDynamicCopy(hr, er, sizeReg, 'new[]: initialize');
      compiler.deallocateRegister(er);
    }

    // Build the slice descriptor: [pointer][length][capacity]
    // Use saved pointer value since hr was modified during initialization.
    compiler.emitStaticStore(sliceR, savedHr, 1, 'slice.pointer');
    compiler.deallocateRegister(savedHr);
    compiler.emitIncrement(sliceR, 1);
    compiler.emitStaticStore(sliceR, cr, 1, 'slice.length');
    compiler.emitIncrement(sliceR, 1);
    compiler.emitStaticStore(sliceR, cr, 1, 'slice.capacity');

    compiler.deallocateRegister(sizeReg);
    compiler.deallocateRegister(hr);
    compiler.deallocateRegister(cr);
    compiler.deallocateRegister(zeroR);

    // End label for allocation failure jump.
    compiler.emit([
      new LabelDirective(endRef),
    ]);

    // Return the address of the slice descriptor.
    compiler.emitIdentifier(sliceId, 'local', sliceR, false);
    return sliceR;
  }

  private compileStructuralEllipsis(compiler: Compiler, dr: Register, er: Register, cr: Register): void {
    if (!this.elementType) {
      throw new InternalError(`${this} has not been typechecked`);
    }

    const loopRef = compiler.generateReference('new_ellipsis');

    const loopR = compiler.allocateRegister();
    const di = compiler.allocateRegister(); // The index within the destination.
    const si = compiler.allocateRegister(); // Copy of source pointer (reset each iteration).
    const ci = compiler.allocateRegister(); // Counts the number of *elements* that have been written.
    const tr = compiler.allocateRegister();

    compiler.emit([
      new ConstantDirective(loopR, new ReferenceConstant(loopRef)),
      new ConstantDirective(ci, new ImmediateConstant(0)).comment('initialize counter'),
      new InstructionDirective(Instruction.createOperation(Operation.MOV, di, dr)).comment('new[]: destination[0]'),
      new LabelDirective(loopRef),
      // Reset source pointer each iteration (emitStaticCopy advances it).
      new InstructionDirective(Instruction.createOperation(Operation.MOV, si, er)).comment('reset source pointer'),
    ]);

    // Copy from si to di. Both are advanced by emitStaticCopy.
    compiler.emitStaticCopy(di, si, this.elementType.size, 'structural ellipsis');
    // di is now advanced to next element position (no need to increment separately).

    compiler.emitIncrement(ci, 1, 'increment counter');
    // EQ(ci, cr) returns 1 when ci == cr (done), 0 when ci != cr (continue)
    // JZ jumps when condition is zero, so it jumps when ci != cr (continue looping)
    compiler.emit([
      new InstructionDirective(Instruction.createOperation(Operation.EQ, tr, ci, cr)).comment('check for end of element loop'),
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, tr, loopR)),
    ]);

    compiler.deallocateRegister(loopR);
    compiler.deallocateRegister(di);
    compiler.deallocateRegister(si);
    compiler.deallocateRegister(ci);
    compiler.deallocateRegister(tr);
  }

  public toString() {
    if (this.expression) {
      if (this.ellipsis) {
        return `new ${this.elementType}[${this.size}] ... ${this.expression}`;
      }
      return `new ${this.elementType}[${this.size}] = ${this.expression}`;
    }
    return `new ${this.elementType}[${this.size}]`;
  }
}
writeOnce(NewArrayExpression, 'elementType');

export {
  NewArrayExpression, NewExpression,
};
