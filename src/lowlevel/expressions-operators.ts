import { ConstantDirective, ImmediateConstant, InstructionDirective, LabelDirective } from '@/assembly/assembly';
import { Immediate } from '@/lib/types';
import { Instruction, Operation, Register } from '@/vm/instructions';
import { InternalError } from '@/lib/util';
import type { IFileRange, IParseOptions } from '@/lib/util';
import { Compiler } from './compiler';
import { TypeTable } from './tables';
import { KindChecker, TypeChecker } from './typechecker';
import { ArrayType, FunctionType, PointerType, SliceType, Type } from './types';
import { Expression } from './expressions-base';
import { floatToInt, NullExpression } from './expressions-primary';

///////////////////////////////////////////////////////////////////////
// Cast, binary, unary, and conditional expressions.
// See `expressions-base.ts` for the register naming convention.
///////////////////////////////////////////////////////////////////////
class CastExpression extends Expression {
  // Whether this cast extracts a pointer from a slice.
  private sliceToPointer: boolean = false;
  // Conversion type: 'itof' | 'ftoi' | null
  private floatConversion: 'itof' | 'ftoi' | null = null;
  // Source type when this cast converts an array (or pointer to array) to a slice.
  private sliceConversion?: Type;

  public constructor(
    private readonly type: Type,
    private readonly expression: Expression,
    private readonly unsafe: boolean = false,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): CastExpression {
    return new CastExpression(
      this.type.substitute(typeTable),
      this.expression.substitute(typeTable),
      this.unsafe,
    ).at(this.location);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    this.type.kindcheck(context, new KindChecker());

    // Don't use contextual typing for float/byte casts to avoid int literals becoming float literals.
    // We want `<float>42` to typecheck as int->float conversion, not contextually typed float.
    // But we still want contextual typing for pointer casts like `<* byte>null`.
    const targetIsScalar = this.type.isFloat || this.type.isConvertibleTo(Type.Byte) || this.type.isConvertibleTo(Type.Int);
    const type = this.expression.typecheck(context, targetIsScalar ? undefined : this.type);

    // We can safely cast away nominal differences.
    if (this.type.isConvertibleTo(type)) {
      if (this.unsafe) {
        this.warning(context, `unnecessary unsafe cast between ${this.type} and ${type}`);
      }
      return this.type;
    }

    // We can safely cast an array (or pointer to array) to a slice.
    if (Type.isSliceConversion(type, this.type)) {
      this.sliceConversion = type;
      return this.type;
    }

    // We can safely cast between integer and float types.
    if (this.type.isFloat && type.isInteger) {
      this.floatConversion = 'itof';
      return this.type;
    }
    if (this.type.isInteger && type.isFloat) {
      this.floatConversion = 'ftoi';
      return this.type;
    }

    // We can unsafely cast between integral types.
    if (this.type.integral && type.integral) {
      if (!this.unsafe) {
        this.error(context, `unsafe cast between ${this.type} and ${type}`);
      }
      return this.type;
    }

    // We can unsafely cast a slice to an integral type (extracts the data pointer).
    const cType = type.resolve();
    if (this.type.integral && cType instanceof SliceType) {
      if (!this.unsafe) {
        this.error(context, `unsafe cast between ${this.type} and ${type}`);
      }
      this.sliceToPointer = true;
      return this.type;
    }

    // We can unsafely cast an integral to a sized array for memory-mapped I/O.
    // This treats the address as pointing to the array's data.
    const targetType = this.type.resolve();
    if (type.integral && targetType instanceof ArrayType) {
      if (!this.unsafe) {
        this.error(context, `unsafe cast from ${type} to ${this.type} requires unsafe`);
      }
      return this.type;
    }

    // Otherwise we can't.
    this.error(context, `expected convertible to ${this.type}, actual ${type}`);
    return this.type;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    let r = this.expression.compile(compiler, lvalue);
    if (this.sliceConversion) {
      r = compiler.emitConversion(r, this.sliceConversion, this.type);
    }
    // If casting a slice to an integral, extract the data pointer (first word).
    if (this.sliceToPointer) {
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, r, r)).comment('slice data pointer'),
      ]);
    }
    // Float conversions.
    if (this.floatConversion === 'itof') {
      compiler.emit([
        this.expression.concreteType.isSigned ?
          new InstructionDirective(Instruction.createOperation(Operation.ITOF, r, r)).comment('int to float') :
          new InstructionDirective(Instruction.createOperation(Operation.UTOF, r, r)).comment('unsigned to float'),
      ]);
    } else if (this.floatConversion === 'ftoi') {
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.FTOI, r, r)).comment('float to int'),
      ]);
    }
    return r;
  }

  public makeStatic(): boolean {
    // An array cast from an address lives wherever that address points.
    return this.expression.concreteType.integral || this.expression.makeStatic();
  }

  public escapeReferences(): boolean {
    return this.expression.escape(this.type);
  }

  public toString() {
    return `<${this.type}>(${this.expression})`;
  }

  public constant(): Immediate | undefined {
    // Conversions that change the representation are not folded, except
    // numeric conversions between ints and floats.
    if (this.sliceToPointer || this.sliceConversion) {
      return;
    }
    const constant = this.expression.constant();
    if (constant === undefined) {
      return;
    }
    if (this.floatConversion === 'itof') {
      const value = this.expression.concreteType.isSigned ? constant | 0 : constant >>> 0;
      return floatToInt(value);
    }
    if (this.floatConversion === 'ftoi') {
      return;
    }
    return constant;
  }
}

type BinaryOperator =
  '+' | '-' | '*' | '/' | '%' |
  '&&' | '||' | '|' | '&' |
  '<<' | '>>' |
  '==' | '!=' | '<' | '<=' | '>' | '>=';

class BinaryExpression extends Expression {
  public constructor(
    public readonly operator: BinaryOperator,
    public readonly left: Expression,
    public readonly right: Expression,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): BinaryExpression {
    return new BinaryExpression(
      this.operator,
      this.left.substitute(typeTable),
      this.right.substitute(typeTable),
    ).at(this.location);
  }

  public get isNumericLiteral(): boolean {
    return BinaryExpression.arithmeticOperators.includes(this.operator) &&
      this.left.isNumericLiteral && this.right.isNumericLiteral;
  }

  private static readonly arithmeticOperators: BinaryOperator[] = ['+', '-', '*', '/', '%', '|', '&', '<<', '>>'];

  protected check(context: TypeChecker, contextual?: Type): Type {
    let tLeft: Type;
    let tRight: Type;

    if (this.left instanceof NullExpression) {
      // As below, but `null` can take on any pointer type.
      tRight = this.right.typecheck(context, contextual);
      tLeft = this.left.typecheck(context, tRight);
    } else if (this.left.isNumericLiteral) {
      // Typecheck right first so the literal on the left gets peer context.
      tRight = this.right.typecheck(context, contextual);
      tLeft = this.left.typecheck(context, tRight.numeric ? tRight : contextual);
    } else {
      tLeft = this.left.typecheck(context, contextual);
      tRight = this.right.typecheck(context, tLeft);
    }

    switch (this.operator) {
      case '+':
      case '-':
      case '*':
      case '/': {
        // Arithmetic on numbers of the same type.
        if (!tLeft.numeric) {
          this.error(context, `expected numeric type, actual ${tLeft}`);
        }
        if (!tRight.numeric) {
          this.error(context, `expected numeric type, actual ${tRight}`);
        }
        if (!tLeft.isEqualTo(tRight)) {
          this.error(context, `expected ${tLeft}, actual ${tRight}`);
        }

        return tLeft;
      }

      case '%':
      case '|':
      case '&':
      case '<<':
      case '>>': {
        // These operators only work on integrals, not floats.
        if (!tLeft.integral) {
          this.error(context, `expected integral type, actual ${tLeft}`);
        }
        if (!tRight.integral) {
          this.error(context, `expected integral type, actual ${tRight}`);
        }
        if (!tLeft.isEqualTo(tRight)) {
          this.error(context, `expected ${tLeft}, actual ${tRight}`);
        }

        return tLeft;
      }

      case '&&':
      case '||': {
        // We can only treat boolean-testable types as truthy/falsy.
        if (!tLeft.booleanTest()) {
          this.error(context, `type ${tLeft} cannot be used in boolean context`);
        }
        if (!tRight.booleanTest()) {
          this.error(context, `type ${tRight} cannot be used in boolean context`);
        }

        // Both sides must have the same type.
        if (!tLeft.isEqualTo(tRight)) {
          this.error(context, `expected ${tLeft}, actual ${tRight}`);
        }

        return tLeft;
      }

      case '<':
      case '<=':
      case '>':
      case '>=':
        // We can compare numerics.
        if (!tLeft.numeric) {
          this.error(context, `expected numeric type, actual ${tLeft}`);
        }
        if (!tRight.numeric) {
          this.error(context, `expected numeric type, actual ${tRight}`);
        }
        if (!tLeft.isEqualTo(tRight)) {
          this.error(context, `expected ${tLeft}, actual ${tRight}`);
        }
        return context.builtinType('bool');

      case '==':
      case '!=': {
        // We can equate numerics (including floats), pointers, and functions.
        const leftOk = tLeft.numeric || tLeft.resolve() instanceof PointerType || tLeft.resolve() instanceof FunctionType;
        const rightOk = tRight.numeric || tRight.resolve() instanceof PointerType || tRight.resolve() instanceof FunctionType;
        if (!leftOk) {
          this.error(context, `expected numeric or pointer type, actual ${tLeft}`);
        }
        if (!rightOk) {
          this.error(context, `expected numeric or pointer type, actual ${tRight}`);
        }
        if (!tLeft.isEqualTo(tRight)) {
          this.error(context, `expected ${tLeft}, actual ${tRight}`);
        }
        return context.builtinType('bool');
      }

      default:
        throw new InternalError(`unexpected binary operator ${this.operator}`);
    }
  }

  private static readonly operations: { [op: string]: { int: Operation; float?: Operation; sint?: Operation } } = {
    '+':  { int: Operation.ADD, float: Operation.FADD },
    '-':  { int: Operation.SUB, float: Operation.FSUB },
    '*':  { int: Operation.MUL, float: Operation.FMUL },
    '/':  { int: Operation.DIV, float: Operation.FDIV, sint: Operation.SDIV },
    '%':  { int: Operation.MOD, sint: Operation.SMOD },
    '|':  { int: Operation.OR },
    '&':  { int: Operation.AND },
    '<<': { int: Operation.SHL },
    '>>': { int: Operation.SHR, sint: Operation.SAR },
    '==': { int: Operation.EQ,  float: Operation.FEQ },
    '!=': { int: Operation.NEQ, float: Operation.FEQ }, // FEQ then invert
    '<':  { int: Operation.LT,  float: Operation.FLT, sint: Operation.SLT },
    '>':  { int: Operation.GT,  float: Operation.FGT, sint: Operation.SGT },
    // <= and >= use inverted ops, then control flow uses JNZ
    '<=': { int: Operation.GT,  float: Operation.FGT, sint: Operation.SGT }, // Inverted
    '>=': { int: Operation.LT,  float: Operation.FLT, sint: Operation.SLT }, // Inverted
  };

  private get operation(): Operation {
    const entry = BinaryExpression.operations[this.operator.toString()];
    if (!entry) {
      throw new InternalError(`unexpected binary operator ${this.operator}`);
    }
    const isFloat = this.left.concreteType.isFloat;
    if (isFloat) {
      if (entry.float === undefined) {
        throw new InternalError(`unsupported float operator ${this.operator}`);
      }
      return entry.float;
    }
    if (this.left.concreteType.isSigned && entry.sint !== undefined) {
      return entry.sint;
    }
    return entry.int;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    switch (this.operator) {
      case '&&':
      case '||': {
        // Lazy evaluation.
        //
        // Evaluate left => lr.
        // If zero (`&&`) or non-zero (`||`), jump to exit.
        // Evaluate right, move rr => lr.
        // Exit:
        // Return lr
        const isAnd = this.operator === '&&';
        const lr = this.left.compile(compiler);

        const endRef = compiler.generateReference(isAnd ? 'and_end' : 'or_end');
        compiler.emitBranch(isAnd ? Operation.JZ : Operation.JNZ, lr, this.left.concreteType, endRef);

        const rr = this.right.compile(compiler);

        compiler.emitMove(lr, rr);
        compiler.emit([
          new LabelDirective(endRef).comment(`end ${this.operator}`),
        ]);

        compiler.deallocateRegister(rr);

        return lr;
      }

      case '<':
      case '>':
      case '==': {
        // LT/GT/EQ return 1 when true, 0 when false (standard semantics)
        const lr = this.left.compile(compiler);
        const rr = this.right.compile(compiler);

        const r = compiler.allocateRegister();
        compiler.emit([
          new InstructionDirective(Instruction.createOperation(this.operation, r, lr, rr)),
        ]);
        compiler.deallocateRegister(lr);
        compiler.deallocateRegister(rr);
        return r;
      }

      case '!=': {
        // For floats: use FEQ then invert with EQ(r, 0)
        // For integrals: use NEQ directly
        const lr = this.left.compile(compiler);
        const rr = this.right.compile(compiler);

        const r = compiler.allocateRegister();
        if (this.left.concreteType.isFloat) {
          const zr = compiler.allocateRegister();
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.FEQ, r, lr, rr)),
            new ConstantDirective(zr, new ImmediateConstant(0)),
            new InstructionDirective(Instruction.createOperation(Operation.EQ, r, r, zr)),
          ]);
          compiler.deallocateRegister(zr);
        } else {
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.NEQ, r, lr, rr)),
          ]);
        }
        compiler.deallocateRegister(lr);
        compiler.deallocateRegister(rr);
        return r;
      }

      case '<=':
      case '>=': {
        // We don't have LE/GE, so use inverted op then invert result
        // a <= b: GT(a,b) returns 1 if a > b, then EQ(r,0) inverts to 1 if a <= b
        // a >= b: LT(a,b) returns 1 if a < b, then EQ(r,0) inverts to 1 if a >= b
        const lr = this.left.compile(compiler);
        const rr = this.right.compile(compiler);

        const r = compiler.allocateRegister();
        const zr = compiler.allocateRegister();
        compiler.emit([
          new InstructionDirective(Instruction.createOperation(this.operation, r, lr, rr)),
          new ConstantDirective(zr, new ImmediateConstant(0)),
          new InstructionDirective(Instruction.createOperation(Operation.EQ, r, r, zr)),
        ]);
        compiler.deallocateRegister(lr);
        compiler.deallocateRegister(rr);
        compiler.deallocateRegister(zr);
        return r;
      }

      default: {
        const lr = this.left.compile(compiler);
        const rr = this.right.compile(compiler);

        const r = compiler.allocateRegister();
        compiler.emit([
          new InstructionDirective(Instruction.createOperation(this.operation, r, lr, rr)),
        ]);

        compiler.deallocateRegister(lr);
        compiler.deallocateRegister(rr);

        return r;
      }
    }
  }

  public toString() {
    return `(${this.left}) ${this.operator} (${this.right})`;
  }

  public static build(left: Expression, tail: [BinaryOperator, Expression][], range?: IFileRange, text: string = '', options?: IParseOptions): Expression {
    return tail.reduce((left, [op, right]) => {
      return new BinaryExpression(op, left, right).at(range!, text, options);
    }, left);
  }
}

type UnaryOperator = '-' | '+' | '*' | '&' | '!' | 'len' | 'cap';

class UnaryExpression extends Expression {
  public constructor(
    private readonly operator: UnaryOperator,
    private readonly expression: Expression,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): UnaryExpression {
    return new UnaryExpression(
      this.operator,
      this.expression.substitute(typeTable),
    ).at(this.location);
  }

  public get isNumericLiteral(): boolean {
    return (this.operator === '-' || this.operator === '+') && this.expression.isNumericLiteral;
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    const passContextual = this.operator === '+' || this.operator === '-';
    const type = this.expression.typecheck(context, passContextual ? contextual : undefined);

    switch (this.operator) {
      case '+':
      case '-': {
        if (type.numeric) {
          return type;
        }

        if (!type.err) {
          this.error(context, `expected numeric type, actual ${type}`);
        }
        return Type.Error;
      }
      case '!': {
        if (!type.booleanTest()) {
          this.error(context, `type ${type} cannot be used in boolean context`);
        }
        return context.builtinType('bool');
      }

      case '*': {
        const cType = type.resolve();

        if (cType.err) {
          return cType;
        }

        if (cType instanceof PointerType) {
          return cType.dereference();
        }

        this.error(context, `expected pointer type, actual ${type}`);
        return Type.Error;
      }
      case '&': {
        // We can't take the address of void.
        if (type.isVoid) {
          this.error(context, `expected non-void type, actual ${type}`);
        }

        // We can't take the address of something that isn't assignable.
        if (!this.expression.assignable) {
          this.error(context, `expected assignable expression`);
        }

        // Otherwise we can take the address of anything.
        return new PointerType(type);
      }

      case 'len':
      case 'cap': {
        const cType = type.resolve();
        if (!(cType instanceof ArrayType) && !SliceType.isSliceLike(cType)) {
          this.error(context, `expected array or slice type, actual ${type}`);
        }
        return Type.Byte;
      }
      default:
        throw new InternalError(`unexpected unary operator ${this.operator}`);
    }
  }

  public get assignable() {
    // Dereferences are assignable.
    if (this.operator === '*') {
      return true;
    }

    // `len x` is assignable for slices (writes to length field).
    // For fixed-size arrays, length is a compile-time constant and not assignable.
    if (this.operator === 'len') {
      const exprType = this.expression.concreteType.resolve();
      if (exprType instanceof ArrayType) {
        return false;
      }
      return true;
    }

    return false;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    switch (this.operator) {
      case '+':
        // This is actually a no-op.
        return this.expression.compile(compiler);
      case '-': {
        // Compile as `0 - e`; for floats use `-0.0 - e` so that negating `0.0` gives `-0.0`.
        const er = this.expression.compile(compiler);
        const zr = compiler.allocateRegister();
        const isFloat = this.expression.concreteType.isFloat;
        compiler.emit([
          new ConstantDirective(zr, new ImmediateConstant(isFloat ? floatToInt(-0) : 0)).comment(`${this}`),
          new InstructionDirective(Instruction.createOperation(isFloat ? Operation.FSUB : Operation.SUB, er, zr, er)),
        ]);
        compiler.deallocateRegister(zr);
        return er;
      }
      case '!': {
        const er = this.expression.compile(compiler);
        const tr = compiler.emitTruthTest(er, this.expression.concreteType);

        // We want !0 == 1, and !(non-zero) == 0. This is exactly the semantics of `EQ`.
        const r = compiler.allocateRegister();
        compiler.emit([
          new ConstantDirective(r, new ImmediateConstant(0)).comment(`${this}`),
          new InstructionDirective(Instruction.createOperation(Operation.EQ, r, r, tr)),
        ]);
        compiler.releaseTruthTest(tr, er);
        compiler.deallocateRegister(er);
        return r;
      }

      case '*': {
        // Compile the nested value as an rvalue.
        const r = this.expression.compile(compiler, false);

        // TODO: eliminate this check when possible.
        compiler.emitNullCheck(r);

        // Not all expressions of the form `*e` must be dereferenced. For instance,
        // if `e` is an identifier refering to a struct, then `e` is already the address
        // of the struct.
        if (this.dereference(lvalue)) {
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.LOAD, r, r)).comment(`${this}`),
          ]);
        }
        return r;
      }
      case '&': {
        // We can only take the address of something that is assignable;
        // if we compile it as an lvalue, we'll get an address.
        return this.expression.compile(compiler, true);
      }

      case 'cap': {
        const exprType = this.expression.concreteType.resolve();

        if (exprType instanceof ArrayType) {
          // Fixed-size array: capacity is a compile-time constant.
          const er = compiler.allocateRegister();
          compiler.emit([
            new ConstantDirective(er, new ImmediateConstant(exprType.length)).comment(`array capacity ${exprType.length}`),
          ]);
          return er;
        }

        // Slice or slice-like struct: load capacity from memory.
        const er = this.expression.compile(compiler);
        const sliceInfo = SliceType.getSliceInfo(exprType);
        if (sliceInfo) {
          compiler.emitIncrement(er, sliceInfo.capacityOffset, 'capacity offset');
          if (this.dereference(lvalue)) {
            compiler.emit([
              new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er)).comment(`${this}`),
            ]);
          }
        }
        return er;
      }
      case 'len': {
        const exprType = this.expression.concreteType.resolve();

        if (exprType instanceof ArrayType) {
          // Fixed-size array: return compile-time constant length.
          const er = compiler.allocateRegister();
          compiler.emit([
            new ConstantDirective(er, new ImmediateConstant(exprType.length)).comment(`array length ${exprType.length}`),
          ]);
          return er;
        }

        // Slice or slice-like struct: load length from memory.
        const er = this.expression.compile(compiler);
        const sliceInfo = SliceType.getSliceInfo(exprType);
        if (sliceInfo) {
          compiler.emitIncrement(er, sliceInfo.lengthOffset, 'length offset');
        }

        if (this.dereference(lvalue)) {
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er)).comment(`${this}`),
          ]);
        }
        return er;
      }
      default:
        throw new InternalError(`unexpected unary operator ${this.operator}`);
    }
  }

  public compileAssignmentCheck(compiler: Compiler, lr: Register, vr: Register): void {
    switch (this.operator) {
      case 'len': {
        const exprType = this.expression.concreteType.resolve();

        // Fixed-size arrays are not assignable (checked in assignable getter).
        if (exprType instanceof ArrayType) {
          throw new InternalError(`cannot assign length of fixed-size array`);
        }

        if (SliceType.isSliceLike(exprType)) {
          // Slice layout: [pointer][length][capacity]
          // lr is the address of length (offset 1 from slice base)
          // Capacity is at offset 2, which is lr + 1
          const ar = compiler.allocateRegister();
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.ADD, ar, lr, Compiler.ONE)).comment('get slice capacity address'),
          ]);
          compiler.emitCapacityCheck(ar, vr);
          compiler.deallocateRegister(ar);
        }
        break;
      }
      default:
        break;
    }
    return;
  }

  public toString() {
    return `${this.operator}(${this.expression})`;
  }
}

class ConditionalExpression extends Expression {
  public constructor(
    private readonly condition: Expression,
    private readonly ifExpression: Expression,
    private readonly elseExpression: Expression,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable) {
    return new ConditionalExpression(
      this.condition.substitute(typeTable),
      this.ifExpression.substitute(typeTable),
      this.elseExpression.substitute(typeTable),
    ).at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
    // A conditional's `condition` should be a type that is valid in a boolean context.
    const conditionType = this.condition.typecheck(context);
    if (!conditionType.booleanTest()) {
      this.error(context, `type ${conditionType} cannot be used in boolean context`);
    }

    // Each branch of the conditional should have the same type. Branches get the
    // contextual type; without one, a numeric literal branch takes its peer's type.
    let ifType: Type;
    let elseType: Type;
    if (!contextual && this.ifExpression.isNumericLiteral) {
      elseType = this.elseExpression.typecheck(context);
      ifType = this.ifExpression.typecheck(context, elseType.numeric ? elseType : undefined);
    }
    else {
      ifType = this.ifExpression.typecheck(context, contextual);
      elseType = this.elseExpression.typecheck(context, contextual || ifType);
    }
    if (!ifType.isEqualTo(elseType)) {
      this.error(context, `expected ${ifType}, actual ${elseType}`);
    }

    return ifType;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const cr = this.condition.compile(compiler);

    const elseRef = compiler.generateReference('cond_else');
    const endRef = compiler.generateReference('cond_end');
    compiler.emitBranch(Operation.JZ, cr, this.condition.concreteType, elseRef);

    const ir = this.ifExpression.compile(compiler, lvalue);

    compiler.emitMove(cr, ir);
    compiler.deallocateRegister(ir);
    compiler.emitJump(endRef);

    compiler.emit([
      new LabelDirective(elseRef),
    ])

    const er = this.elseExpression.compile(compiler, lvalue);
    compiler.emitMove(cr, er);
    compiler.emit([
      new LabelDirective(endRef),
    ]);

    compiler.deallocateRegister(er);

    return cr;
  }

  public makeStatic(): boolean {
    const ifStatic = this.ifExpression.makeStatic();
    const elseStatic = this.elseExpression.makeStatic();
    return ifStatic && elseStatic;
  }

  public escapeReferences(): boolean {
    const ifEscapes = this.ifExpression.escapeReferences();
    const elseEscapes = this.elseExpression.escapeReferences();
    return ifEscapes && elseEscapes;
  }

  public toString() {
    return `(${this.condition}) ? (${this.ifExpression}) : (${this.elseExpression})`;
  }

  public static build(left: Expression, tail: [Expression, Expression][], range?: IFileRange, text: string = '', options?: IParseOptions) {
    return tail.reduce((left, [ifExpression, elseExpression]) => {
      return new ConditionalExpression(left, ifExpression, elseExpression).at(range!, text, options);
    }, left);
  }
}

export {
  BinaryExpression, CastExpression, ConditionalExpression, UnaryExpression,
};
