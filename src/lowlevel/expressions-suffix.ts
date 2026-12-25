import { ConstantDirective, ImmediateConstant, InstructionDirective } from '@/assembly/assembly';
import { Instruction, Operation, Register } from '@/vm/instructions';
import { InternalError, writeOnce } from '@/lib/util';
import type { IFileRange, IParseOptions } from '@/lib/util';
import { Compiler, StorageCompiler } from './compiler';
import { TypeTable } from './tables';
import { KindChecker, TypeChecker } from './typechecker';
import { ArrayType, FunctionType, PointerType, SliceType, SLICE_DESCRIPTOR_SIZE, StructType, TemplateType, Type, VariableType } from './types';
import { Expression } from './expressions-base';
import { UnaryExpression } from './expressions-operators';

///////////////////////////////////////////////////////////////////////
// Call, member, index, and slice expressions.
// See `expressions-base.ts` for the register naming convention.
///////////////////////////////////////////////////////////////////////
class CallExpression extends Expression {
  private functionType!: FunctionType;

  public constructor(
    private readonly expression: Expression,
    private readonly argumentExpressions: readonly Expression[],
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): Expression {
    return new CallExpression(
      this.expression.substitute(typeTable),
      this.argumentExpressions.map((expression) => {
        return expression.substitute(typeTable);
      }),
    ).at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    const type = this.expression.typecheck(context);

    const cType = type.resolve();

    if (cType.err) {
      return cType;
    }

    if (cType instanceof TemplateType) {
      const argumentTypes = this.argumentExpressions.map((argumentExpression) => {
        return argumentExpression.typecheck(context);
      });
      const returnType = contextual || new VariableType();
      const expectedType = new FunctionType(
        argumentTypes,
        returnType,
      ).at(this.location);

      const inferredType = cType.infer(context, new KindChecker(), expectedType, this.location);
      if (!inferredType) {
        this.error(context, `unable to infer template instantiation, actual ${type}`);
        return Type.Error;
      }
      if (!(inferredType instanceof FunctionType)) {
        this.error(context, `expected function type, actual ${inferredType}`);
        return Type.Error;
      }

      this.functionType = inferredType;
      return inferredType.returnType;
    }

    if (cType instanceof FunctionType) {
      if (this.argumentExpressions.length !== cType.arity) {
        this.error(context, `expected ${cType.arity} arguments, actual ${this.argumentExpressions.length}`);
      }

      // Check each argument's type.
      this.argumentExpressions.forEach((argumentExpression, i) => {
        const expectedType = cType.argumentTypes[i];
        const argumentType = argumentExpression.typecheck(context, expectedType);

        // Don't raise an error if we passed too many arguments here, we
        // already did above.
        if (expectedType && !argumentType.isAssignableTo(expectedType)) {
          this.error(context, `expected ${expectedType}, actual ${argumentType}`);
        }
      });

      // The resulting type is the function's return type.
      this.functionType = cType;
      return cType.returnType;
    }

    this.error(context, `expected function type, actual ${type}`);
    return Type.Error;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const tr = this.expression.compile(compiler);

    // TODO: remove this when possible.
    compiler.emitNullCheck(tr);

    return compiler.emitCall(tr, () => {
      let argSize = 0;

      // Non-integral return: allocate storage and push destination as hidden first arg.
      const returnType = this.functionType.returnType;
      if (returnType.returnsByPointer) {
        if (!(compiler instanceof StorageCompiler)) {
          throw new InternalError('expected storage for non-integral return');
        }
        const identifier = compiler.generateIdentifier('return');
        compiler.allocateStorage(identifier, returnType.size);
        const r = compiler.allocateRegister();
        compiler.emitIdentifier(identifier, 'local', r, false);
        compiler.emitPush(r, 'push return destination');
        compiler.deallocateRegister(r);
        argSize += 1;
      }

      // Compile and push each argument.
      this.argumentExpressions.forEach((argumentExpression, i) => {
        const expectedType = this.functionType.argumentTypes[i];
        let r = argumentExpression.compile(compiler);
        r = compiler.emitConversion(r, argumentExpression.concreteType, expectedType);

        if (expectedType.integral || expectedType.isFloat) {
          compiler.emitPush(r, 'push argument');
        } else {
          compiler.emitPushMany(expectedType.size, 'allocate argument storage');
          const sp = compiler.allocateRegister();
          compiler.emitMove(sp, Compiler.SP);
          compiler.emitStaticCopy(sp, r, expectedType.size, 'store argument');
          compiler.deallocateRegister(sp);
        }

        compiler.deallocateRegister(r);
        argSize += expectedType.size;
      });

      return argSize;
    });
  }

  public makeStatic(): boolean {
    // Multi-word results are returned into the caller's frame.
    return false;
  }

  public toString() {
    const args = this.argumentExpressions.join(', ');
    return `${this.expression}(${args})`;
  }
}

type Suffix = {
  index?: Expression;
  unsafe?: boolean;
  deref?: boolean;
  identifier?: string;
  pointer?: boolean;
  expressions?: readonly Expression[];
  isSlice?: boolean;
  lo?: Expression;
  hi?: Expression;
  range: IFileRange;
  text: string;
  options?: IParseOptions
};

abstract class SuffixExpression extends Expression {
  public constructor(
    public readonly expression: Expression,
  ) {
    super();
  }

  public static build(expression: Expression, suffixes: Suffix[]) {
    return suffixes.reduce((expression, suffix) => {
      if (suffix.identifier !== undefined && suffix.pointer) {
        return new ArrowExpression(expression, suffix.identifier).at(suffix.range, suffix.text, suffix.options);
      }
      if (suffix.identifier !== undefined && !suffix.pointer) {
        return new DotExpression(expression, suffix.identifier).at(suffix.range, suffix.text, suffix.options);
      }
      if (suffix.isSlice) {
        return new SliceExpression(expression, suffix.lo, suffix.hi).at(suffix.range, suffix.text, suffix.options);
      }
      if (suffix.index !== undefined) {
        if (suffix.deref) {
          expression = new UnaryExpression('*', expression).at(suffix.range, suffix.text, suffix.options);
        }
        return new IndexExpression(expression, suffix.index, suffix.unsafe).at(suffix.range, suffix.text, suffix.options);
      }
      if (suffix.expressions !== undefined) {
        return new CallExpression(expression, suffix.expressions).at(suffix.range, suffix.text, suffix.options);
      }
      throw new InternalError('invalid suffix');
    }, expression);
  }

  public static createIndex(index: Expression, unsafe: boolean, deref: boolean, range: IFileRange, text: string, options?: IParseOptions): Suffix {
    return { index, unsafe, deref, range, text, options };
  }

  public static createMember(identifier: string, pointer: boolean, range: IFileRange, text: string, options?: IParseOptions): Suffix {
    return { identifier, pointer, range, text, options };
  }

  public static createCall(expressions: readonly Expression[], range: IFileRange, text: string, options?: IParseOptions): Suffix {
    return { expressions, range, text, options };
  }

  public static createSlice(lo: Expression | undefined, hi: Expression | undefined, range: IFileRange, text: string, options?: IParseOptions): Suffix {
    return { isSlice: true, lo, hi, range, text, options };
  }
}

class DotExpression extends SuffixExpression {
  private offset!: number;

  public constructor(
    expression: Expression,
    public readonly identifier: string,
  ) {
    super(expression);
  }

  public substitute(typeTable: TypeTable): DotExpression {
    return new DotExpression(
      this.expression.substitute(typeTable),
      this.identifier,
    ).at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    const type = this.expression.typecheck(context);
    const cType = type.resolve();

    if (cType.err) {
      return cType;
    }

    if (cType instanceof StructType) {
      const member = cType.member(this.identifier);
      if (member !== undefined) {
        // Store index for later use during compilation.
        this.offset = cType.offset(this.identifier)
        return member.type;
      }
      this.error(context, `struct type ${type} has no member ${this.identifier}`);
      return Type.Error;
    }

    this.error(context, `expected struct type, actual ${type}`);
    return Type.Error;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const er = this.expression.compile(compiler);

    compiler.emitIncrement(er, this.offset, `.${this.identifier}`);

    // We only dereference when we are evaluating an integral, e.g. `point.x` when
    // `x` is a byte.
    if (this.dereference(lvalue)) {
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er)),
      ]);
    }

    return er;
  }

  public get assignable() {
    // A member of a temporary (e.g. `f().x`) is not assignable.
    return this.expression.assignable;
  }

  public makeStatic(): boolean {
    return this.expression.makeStatic();
  }

  public toString() {
    return `(${this.expression}).${this.identifier}`;
  }
}
writeOnce(DotExpression, 'offset');

class ArrowExpression extends SuffixExpression {
  private offset!: number;

  public constructor(
    expression: Expression,
    public readonly identifier: string,
  ) {
    super(expression);
  }

  public substitute(typeTable: TypeTable): Expression {
    return new ArrowExpression(
      this.expression.substitute(typeTable),
      this.identifier,
    ).at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    const type = this.expression.typecheck(context);
    const cType = type.resolve();

    if (cType.err) {
      return cType;
    }

    if (!(cType instanceof PointerType)) {
      this.error(context, `expected pointer to struct type, actual ${type}`);
      return Type.Error;
    }

    const structType = cType.dereference().resolve();
    if (!(structType instanceof StructType)) {
      this.error(context, `expected pointer to struct type, actual ${type}`);
      return Type.Error;
    }

    const member = structType.member(this.identifier);
    if (member !== undefined) {
      // Store index for later use during compilation.
      this.offset = structType.offset(this.identifier);
      return member.type;
    }

    this.error(context, `invalid identifier ${this.identifier}`);
    return Type.Error;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const er = this.expression.compile(compiler);

    // TODO: remove when not null.
    compiler.emitNullCheck(er);

    // We only need to adjust our pointer when we are indexing into the object;
    // if we are referencing the first value, we don't need to.
    compiler.emitIncrement(er, this.offset, `->${this.identifier}`);

    // We only dereference when we are evaluating an integral, e.g. `point->x` when
    // `x` is a byte.
    if (this.dereference(lvalue)) {
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er)).comment(`deference ${this}`),
      ]);
    }

    return er;
  }

  public get assignable() {
    return true;
  }

  public toString() {
    return `(${this.expression})->${this.identifier}`;
  }
}
writeOnce(ArrowExpression, 'offset');

class IndexExpression extends SuffixExpression {
  private stride!: number;

  public constructor(
    expression: Expression,
    public readonly index: Expression,
    public readonly unsafe: boolean = false,
  ) {
    super(expression);
  }

  public substitute(typeTable: TypeTable): Expression {
    return new IndexExpression(
      this.expression.substitute(typeTable),
      this.index.substitute(typeTable),
      this.unsafe,
    ).at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    const type = this.expression.typecheck(context);
    const cType = type.resolve();
    const indexType = this.index.typecheck(context);

    let elementType;
    if (cType instanceof ArrayType) {
      elementType = cType.index();
    }
    else if (cType instanceof SliceType) {
      elementType = cType.index();
    }
    else if (cType instanceof PointerType) {
      if (!this.unsafe) {
        this.error(context, `unsafe index on ${type}`);
      }
      elementType = cType.dereference();
    }
    else if (cType === Type.Error) {
      // Shhhh....
      elementType = Type.Error;
    }
    else {
      this.error(context, `expected array, slice, or pointer type, actual ${type}`);
      return Type.Error;
    }

    // We can only index by an integer type.
    if (!indexType.isInteger) {
      this.error(context, `index expected integer type, actual ${indexType}`);
    }

    // We may have an invalid type for which we cannot compute a size;
    // in this case we'll have already recorded an error.
    try {
      this.stride = elementType.size;
    }
    catch (e) { }
    return elementType;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const er = this.expression.compile(compiler);
    const ir = this.index.compile(compiler);

    // If the expression is a pointer, we should check that it is not null.
    if (this.unsafe) {
      compiler.emitNullCheck(er);
    }

    // If the expression is an array or slice, we should insert bounds checks.
    // Array layout: [elem0][elem1]... - length is compile-time constant
    // Slice layout: [pointer][length][capacity] - length at offset 1
    const exprType = this.expression.concreteType.resolve();
    if (exprType instanceof ArrayType && !this.unsafe) {
      compiler.emitStaticBoundsCheck(ir, exprType.length);
    }
    else if (exprType instanceof SliceType && !this.unsafe) {
      compiler.emitBoundsCheck(er, ir, 1);
    }

    // The left side is an array; we need to know the size of each element
    // so that we can index into the correct location. So we multiply the index
    // by the stride to get the actual offset.
    if (this.stride > 1) {
      const sr = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(sr, new ImmediateConstant(this.stride)).comment(`stride ${this.stride}`),
        new InstructionDirective(Instruction.createOperation(Operation.MUL, ir, ir, sr)).comment('actual index'),
      ]);
      compiler.deallocateRegister(sr);
    }

    // For arrays: data starts at offset 0 (no length header).
    // For slices: load the pointer (first word) which points to data.
    if (exprType instanceof SliceType) {
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er)).comment('slice data pointer'),
      ]);
    }

    // Then we add the actual offset to the data pointer.
    compiler.emit([
      new InstructionDirective(Instruction.createOperation(Operation.ADD, er, er, ir)),
    ]);

    // Dereference if required.
    if (this.dereference(lvalue)) {
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er))
      ]);
    }
    compiler.deallocateRegister(ir);

    return er;
  }

  public get assignable() {
    // Elements of slices and pointers live elsewhere; elements of an array
    // are assignable only when the array is.
    if (this.expression.concreteType.resolve() instanceof ArrayType) {
      return this.expression.assignable;
    }
    return true;
  }

  public makeStatic(): boolean {
    return !(this.expression.concreteType instanceof ArrayType) || this.expression.makeStatic();
  }

  public toString() {
    return `(${this.expression})[${this.index}]`;
  }
}

/**
 * Slice expression: x[lo:hi] creates a new slice from an array or slice.
 * - lo defaults to 0 if omitted
 * - hi defaults to len(x) if omitted
 */
class SliceExpression extends SuffixExpression {
  private stride!: number;

  public constructor(
    expression: Expression,
    public readonly lo: Expression | undefined,
    public readonly hi: Expression | undefined,
  ) {
    super(expression);
  }

  public substitute(typeTable: TypeTable): Expression {
    return new SliceExpression(
      this.expression.substitute(typeTable),
      this.lo?.substitute(typeTable),
      this.hi?.substitute(typeTable),
    ).at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    const type = this.expression.typecheck(context);
    const cType = type.resolve();

    let elementType: Type;
    if (cType instanceof ArrayType) {
      elementType = cType.index();
    }
    else if (cType instanceof SliceType) {
      elementType = cType.index();
    }
    else if (cType === Type.Error) {
      elementType = Type.Error;
    }
    else {
      this.error(context, `expected array or slice type, actual ${type}`);
      return Type.Error;
    }

    // Typecheck lo and hi if present.
    if (this.lo) {
      const loType = this.lo.typecheck(context);
      if (!loType.isInteger) {
        this.error(context, `slice lo index expected integer type, actual ${loType}`);
      }
    }
    if (this.hi) {
      const hiType = this.hi.typecheck(context);
      if (!hiType.isInteger) {
        this.error(context, `slice hi index expected integer type, actual ${hiType}`);
      }
    }

    try {
      this.stride = elementType.size;
    }
    catch (e) { }

    // Result is always a slice.
    return new SliceType(elementType).at(this.location);
  }

  public get assignable() {
    return false;
  }

  public escapeReferences(): boolean {
    return this.expression.concreteType instanceof ArrayType ?
      this.expression.makeStatic() :
      this.expression.escapeReferences();
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    // We need StorageCompiler to allocate the slice descriptor.
    if (!(compiler instanceof StorageCompiler)) {
      throw new InternalError(`slice expression requires StorageCompiler`);
    }

    const exprType = this.expression.concreteType.resolve();

    // Allocate result registers for the slice: [pointer][length][capacity]
    const pr = compiler.allocateRegister(); // pointer
    const lr = compiler.allocateRegister(); // length
    const cr = compiler.allocateRegister(); // capacity

    // Compile lo (default to 0)
    let loR: Register;
    if (this.lo) {
      loR = this.lo.compile(compiler);
    }
    else {
      loR = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(loR, new ImmediateConstant(0)).comment('slice lo default 0'),
      ]);
    }

    // Compile hi (or defer to use length)
    let hiR: Register | undefined;
    if (this.hi) {
      hiR = this.hi.compile(compiler);
    }

    const er = this.expression.compile(compiler);

    if (exprType instanceof ArrayType) {
      // Array layout: [data...] (no length header)
      // Use compile-time length for bounds/capacity calculation.
      const arrayLength = exprType.length;
      const origLenR = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(origLenR, new ImmediateConstant(arrayLength)).comment(`array length ${arrayLength}`),
      ]);

      // If hi is not provided, use array length.
      if (!hiR) {
        hiR = compiler.allocateRegister();
        compiler.emit([
          new InstructionDirective(Instruction.createOperation(Operation.MOV, hiR, origLenR)).comment('slice hi default len'),
        ]);
      }

      // Bounds check: lo <= hi <= len.
      compiler.emitOrderCheck(loR, hiR, 'slice lo <= hi');
      compiler.emitOrderCheck(hiR, origLenR, 'slice hi <= len');

      // Compute length = hi - lo.
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.SUB, lr, hiR, loR)).comment('slice length = hi - lo'),
      ]);

      // Compute capacity = origLen - lo.
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.SUB, cr, origLenR, loR)).comment('slice capacity = len - lo'),
      ]);

      // Compute pointer = er + lo * stride (pointing to data[lo]).
      // No length header to skip.
      if (this.stride > 1) {
        const sr = compiler.allocateRegister();
        compiler.emit([
          new ConstantDirective(sr, new ImmediateConstant(this.stride)).comment(`stride ${this.stride}`),
          new InstructionDirective(Instruction.createOperation(Operation.MUL, loR, loR, sr)).comment('lo offset'),
        ]);
        compiler.deallocateRegister(sr);
      }
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.ADD, pr, er, loR)).comment('slice pointer'),
      ]);

      compiler.deallocateRegister(origLenR);
    }
    else if (exprType instanceof SliceType) {
      // Slice layout: [pointer][length][capacity]
      const origPtrR = compiler.allocateRegister();
      const origCapR = compiler.allocateRegister();

      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, origPtrR, er)).comment('slice pointer'),
      ]);
      compiler.emitIncrement(er, 1, 'slice length offset');
      const origLenR = compiler.allocateRegister();
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, origLenR, er)).comment('slice length'),
      ]);
      compiler.emitIncrement(er, 1, 'slice capacity offset');
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, origCapR, er)).comment('slice capacity'),
      ]);

      // If hi is not provided, use original length.
      if (!hiR) {
        hiR = compiler.allocateRegister();
        compiler.emit([
          new InstructionDirective(Instruction.createOperation(Operation.MOV, hiR, origLenR)).comment('slice hi default len'),
        ]);
      }

      // Bounds check: lo <= hi <= cap.
      compiler.emitOrderCheck(loR, hiR, 'slice lo <= hi');
      compiler.emitOrderCheck(hiR, origCapR, 'slice hi <= cap');

      // Compute length = hi - lo.
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.SUB, lr, hiR, loR)).comment('slice length = hi - lo'),
      ]);

      // Compute capacity = origCap - lo.
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.SUB, cr, origCapR, loR)).comment('slice capacity = cap - lo'),
      ]);

      // Compute pointer = origPtr + lo * stride.
      if (this.stride > 1) {
        const sr = compiler.allocateRegister();
        compiler.emit([
          new ConstantDirective(sr, new ImmediateConstant(this.stride)).comment(`stride ${this.stride}`),
          new InstructionDirective(Instruction.createOperation(Operation.MUL, loR, loR, sr)).comment('lo offset'),
        ]);
        compiler.deallocateRegister(sr);
      }
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.ADD, pr, origPtrR, loR)).comment('slice pointer'),
      ]);

      compiler.deallocateRegister(origPtrR);
      compiler.deallocateRegister(origCapR);
      compiler.deallocateRegister(origLenR);
    }

    compiler.deallocateRegister(loR);
    if (hiR) {
      compiler.deallocateRegister(hiR);
    }
    compiler.deallocateRegister(er);

    // Allocate stack storage for the slice descriptor.
    const sliceId = compiler.generateIdentifier('slice');
    compiler.allocateStorage(sliceId, SLICE_DESCRIPTOR_SIZE);
    const sliceR = compiler.allocateRegister();
    compiler.emitIdentifier(sliceId, 'local', sliceR, false);

    // Store the slice values.
    compiler.emitStaticStore(sliceR, pr, 1, 'slice.pointer');
    compiler.emitIncrement(sliceR, 1);
    compiler.emitStaticStore(sliceR, lr, 1, 'slice.length');
    compiler.emitIncrement(sliceR, 1);
    compiler.emitStaticStore(sliceR, cr, 1, 'slice.capacity');

    compiler.deallocateRegister(pr);
    compiler.deallocateRegister(lr);
    compiler.deallocateRegister(cr);

    // Return the address of the slice descriptor.
    compiler.emitIdentifier(sliceId, 'local', sliceR, false);
    return sliceR;
  }

  public toString() {
    const lo = this.lo?.toString() ?? '';
    const hi = this.hi?.toString() ?? '';
    return `(${this.expression})[${lo}:${hi}]`;
  }
}
writeOnce(SliceExpression, 'stride');

export {
  ArrowExpression, CallExpression, DotExpression, IndexExpression, SliceExpression, SuffixExpression,
};
