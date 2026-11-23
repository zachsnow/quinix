import {
  AssemblyProgram,
  ConstantDirective, ImmediateConstant,
  InstructionDirective,
  LabelDirective,
  ReferenceConstant,
  TextData,
} from '@/assembly/assembly';
import { Immediate } from '@/lib/types';
import { Instruction, Operation, Register, } from '@/vm/instructions';
import { duplicates, IFileRange, InternalError, IParseOptions, stringToCodePoints, Syntax, writeOnce } from '@/lib/util';
import { Compiler, StorageCompiler } from './compiler';
import { TypeTable } from './tables';
import { KindChecker, TypeChecker } from './typechecker';
import { ArrayType, FunctionType, PointerType, SliceType, SLICE_DESCRIPTOR_SIZE, Storage, StructType, TemplateType, Type, VariableType } from './types';

///////////////////////////////////////////////////////////////////////
// Expressions.
//
// Register naming convention used throughout this file:
//   lr - left register        rr - right register
//   dr - destination register sr - source register
//   tr - temporary register   cr - count/condition register
//   hr - heap register        mr - multiplier register
//   er - expression register  pr - pointer register
//   zr - zero register
///////////////////////////////////////////////////////////////////////
/**
 * Abstract base class for expressions.
 */
abstract class Expression extends Syntax {
  /**
   * The actual type of the expression determined by typechecking.
   */
  public concreteType!: Type;

  public get isNumericLiteral(): boolean { return false; }

  /**
   *
   * @param bindings generic type bindings.
   */
  public abstract substitute(bindings: TypeTable): Expression;

  /**
   * Typechecks the expression and returns its (non-resolved) type.
   *
   * @param typeTable the type table to use
   * @param symbolTable the symbol table to use
   */
  public abstract typecheck(context: TypeChecker, contextualType?: Type): Type;

  /**
   * Emits instructions that store the "rvalue" of the expression in a register, and returns
   * the register.  For integral expressions the rvalue of the expression is the actual
   * value of the expression, and so the register will hold that value. For non-integral
   * expressions, the rvalue of the expression is the *address* at which the actual value is
   * located.
   *
   * @param compiler the `compiler` managing register allocation, storage, and references.
   * @param lvalue whether to compile the expression as an "lvalue"; for *both* integral
   * and non-integral expressions, the lavlue of the expression is the *address* at which
   * the value of the expression is stored.
   */
  public abstract compile(compiler: Compiler, lvalue?: boolean): Register;

  /**
   * Some assignments (namely, assignments to an array's `len`) require a check.
   *
   * @param compiler the `compiler` managing register allocation, storage, etc.
   * @param dr the register holding the destination.
   * @param sr the register holding the source.
   */
  public compileAssignmentCheck(compiler: Compiler, dr: Register, ar: Register): void { }

  /**
   * Returns whether the code generated for this expression needs to include a dereference.
   *
   * @param lvalue whether this expression is being compield as an "lvalue".
   */
  protected dereference(lvalue?: boolean) {
    // Dereference single-word types (integrals and floats) when not an lvalue.
    return !lvalue && (this.concreteType.integral || this.concreteType.isFloat);
  }

  /**
   * Whether the expression is assignable; this includes global and local
   * variables, index expressions, dot expressions, and dereference expressions.
   */
  public get assignable() {
    return false;
  }

  /**
   * Compiles the given stand-alone expression; for testing.
   *
   * @param expression the expression to compile.
   */
  public static compile(expression: Expression): AssemblyProgram {
    const compiler = new Compiler('expression');
    expression.compile(compiler);

    return new AssemblyProgram(compiler.compile());
  }

  /**
   * Returns the compile-time value of this expression, if there is one.
   */
  public constant(): Immediate | undefined {
    return;
  }

  /**
   * Requests that this expression's value live in static storage, because a
   * reference to it escapes (e.g. a literal returned as a slice). Returns
   * `false` if the expression is known to live in temporary (frame) storage.
   */
  public makeStatic(): boolean {
    return true;
  }
}
writeOnce(Expression, 'concreteType');

class IdentifierExpression extends Expression {
  private qualifiedIdentifier!: string;
  private storage!: Storage;

  private instantiated: boolean = false;

  public constructor(private identifier: string, private typeArgs: Type[]) {
    super();
  }

  public substitute(typeTable: TypeTable) {
    return new IdentifierExpression(
      this.identifier,
      this.typeArgs.map((type) => type.substitute(typeTable)),
    ).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    const lookup = context.symbolTable.lookup(this.identifier);
    const declaration = context.namespace.lookupValue(context, this.identifier);

    let needsReference = false;
    let type: Type;
    let qualifiedIdentifier: string;
    if (lookup !== undefined) {
      // First check for parameters and locals.
      this.storage = lookup.value.storage;
      qualifiedIdentifier = lookup.identity;
      type = lookup.value.type;
    }
    else if (declaration !== undefined) {
      // Next check for globals, functions, and template functions.
      this.storage = declaration.storage;
      qualifiedIdentifier = declaration.qualifiedIdentifier;
      type = declaration.type;

      // Only globally-scoped identifiers need to be recorded for
      // liveness analysis.
      needsReference = true;
    }
    else {
      this.error(context, `unknown identifier ${this.identifier}`);
      return Type.Error;
    }

    const cType = type.resolve();

    // Explicitly instantiated template type.
    if (this.typeArgs.length) {
      // Elaborate and check type arguments in this context.
      this.typeArgs.forEach((typeArg) => {
        typeArg.kindcheck(context, new KindChecker());
      });

      // Only templates can be instantiated.
      const cType = type.resolve();
      if (!(cType instanceof TemplateType)) {
        this.error(context, `unexpected type arguments ${this.typeArgs.join(', ')}`);
        return Type.Error;
      }

      // We mangle the identifier in the same way as when we compile
      // each template instantiation so that when we compile the reference
      // to this function we will find it.
      const instantiatedType = cType.instantiate(context, new KindChecker(), this.typeArgs, this.location);
      this.qualifiedIdentifier = `${qualifiedIdentifier}<${instantiatedType.toQualifiedString()}>`;
      if (needsReference) {
        context.reference(this.qualifiedIdentifier);
      }

      return instantiatedType;
    }

    // Uninstantiated template type.
    if (cType instanceof TemplateType) {
      // If we have an uninstantiated template, we must eventually instantiate
      // it or we won't be able to compile it.
      context.addCheck(() => {
        if (!this.instantiated) {
          this.error(context, `${this} not instantiated`);
        }
      });

      // Once we instantiate this type, we need to record the mangled name
      // so we can emit it during compilation.
      return cType.extendInstantiators((ctx, k, instantiatedType: Type) => {
        this.instantiated = true;
        this.qualifiedIdentifier = `${qualifiedIdentifier}<${instantiatedType.toQualifiedString()}>`;
        if (needsReference) {
          context.reference(this.qualifiedIdentifier);
        }
      });
    }

    // Non-templated case.
    this.qualifiedIdentifier = qualifiedIdentifier;
    if (needsReference) {
      context.reference(this.qualifiedIdentifier);
    }
    return type;
  }

  public compile(compiler: Compiler, lvalue: boolean): Register {
    const r = compiler.allocateRegister();

    // We only dereference when we are evaluating an integral.
    compiler.emitIdentifier(this.qualifiedIdentifier, this.storage, r, this.dereference(lvalue));
    return r;
  }

  public dereference(lvalue: boolean): boolean {
    if (this.storage === 'function') {
      return false;
    }
    return super.dereference(lvalue);
  }

  public get assignable() {
    return true;
  }

  public makeStatic(): boolean {
    return this.storage !== 'local' && this.storage !== 'parameter';
  }

  public toString() {
    return this.identifier;
  }
}
writeOnce(IdentifierExpression, 'qualifiedIdentifier');
writeOnce(IdentifierExpression, 'storage');

class IntLiteralExpression extends Expression {
  public readonly immediate: Immediate;

  // Whether this literal was typed as a float by its context.
  private floatContext: boolean = false;

  public constructor(immediate: Immediate) {
    super();
    this.immediate = immediate;
  }

  public substitute(typeTable: TypeTable): Expression {
    return new IntLiteralExpression(
      this.immediate,
    ).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextualType?: Type): Type {
    // If we contextually know we want a specific numeric type, let's use that.
    if (contextualType && contextualType.numeric) {
      this.floatContext = contextualType.isFloat;
      return contextualType;
    }
    return Type.Byte;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ImmediateConstant(this.constant())),
    ]);
    return r;
  }

  public toString() {
    return this.immediate.toString();
  }

  public constant(): Immediate {
    // In a float context the literal denotes the float with the same value.
    return this.floatContext ? floatToInt(this.immediate) : this.immediate;
  }

  public get isNumericLiteral(): boolean { return true; }
}

// Float conversion helpers for parsing and display
const floatBuffer = new ArrayBuffer(4);
const floatIntView = new Uint32Array(floatBuffer);
const floatFloatView = new Float32Array(floatBuffer);

function intToFloat(i: number): number {
  floatIntView[0] = i >>> 0;
  return floatFloatView[0];
}

function floatToInt(f: number): number {
  floatFloatView[0] = f;
  return floatIntView[0];
}

class FloatLiteralExpression extends Expression {
  // The 32-bit integer representation of the float
  public readonly immediate: Immediate;

  public constructor(immediate: Immediate) {
    super();
    this.immediate = immediate;
  }

  public substitute(typeTable: TypeTable): Expression {
    return new FloatLiteralExpression(
      this.immediate,
    ).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextualType?: Type): Type {
    return Type.Float;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ImmediateConstant(this.immediate)),
    ]);
    return r;
  }

  public toString() {
    return intToFloat(this.immediate) + 'f';
  }

  public constant(): Immediate | undefined {
    return this.immediate;
  }
}

class BoolLiteralExpression extends Expression {
  public readonly value: boolean;

  public constructor(value: boolean) {
    super();
    this.value = value;
  }

  public substitute(typeTable: TypeTable): Expression {
    return new BoolLiteralExpression(this.value).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextualType?: Type): Type {
    // If we contextually know we want a specific numeric type, let's use that.
    if (contextualType && contextualType.numeric) {
      return contextualType;
    }
    return context.builtinType('bool');
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ImmediateConstant(this.value ? 1 : 0)),
    ]);
    return r;
  }

  public toString() {
    return this.value ? 'true' : 'false';
  }

  public constant(): Immediate | undefined {
    return this.value ? 1 : 0;
  }
}

type LiteralExpression = {
  type: Type;
  expression?: Expression;
}

/**
 * Returns the words of the given literal expressions if they are all
 * single-word compile-time constants, and `undefined` otherwise.
 */
function constantLiteralWords(literalExpressions: readonly LiteralExpression[]): number[] | undefined {
  const words: number[] = [];
  for (const literalExpression of literalExpressions) {
    if (literalExpression.type.size !== 1) {
      return;
    }
    if (!literalExpression.expression) {
      words.push(0);
      continue;
    }
    const constant = literalExpression.expression.constant();
    if (constant === undefined) {
      return;
    }
    words.push(constant);
  }
  return words;
}

/**
 * Compiles literal expressions (string, array, struct literals). Constant literals
 * are emitted as static data; unless `isStatic` is set, the data is then copied into
 * fresh temporary storage so that each evaluation yields an independent value.
 * When `isStatic` is set (the literal escapes, e.g. it is returned as a slice) the
 * address of the static data itself is returned.
 */
function compileLiteralExpressions(hint: string, compiler: Compiler, literalExpressions: readonly LiteralExpression[], isStatic: boolean = false): Register {
  const words = constantLiteralWords(literalExpressions);
  if (words !== undefined && (isStatic || !(compiler instanceof StorageCompiler))) {
    const r = compiler.allocateRegister();
    const reference = compiler.emitStaticData(words, hint);
    compiler.emit([
      new ConstantDirective(r, new ReferenceConstant(reference)).comment(`${hint} data`),
    ]);
    return r;
  }
  if (isStatic) {
    throw new InternalError(`expected constant ${hint}`);
  }

  // We can only compile non-integral literals when our compiler supports storage.
  if (!(compiler instanceof StorageCompiler)) {
    throw new InternalError(`expected storage when compiling literal expression`);
  }

  const identifier = compiler.generateIdentifier(hint);

  // Allocate local storage for the data (no length header).
  let bytes = 0;
  literalExpressions.forEach((literalExpression) => {
    bytes += literalExpression.type.size;
  });
  compiler.allocateStorage(identifier, bytes);

  const r = compiler.allocateRegister();
  const ri = compiler.allocateRegister();

  compiler.emitIdentifier(identifier, 'local', r, false);
  compiler.emitMove(ri, r, 'initialize destination pointer');

  // Constant literals are copied from static data.
  if (words !== undefined) {
    if (words.length) {
      const sr = compiler.allocateRegister();
      const reference = compiler.emitStaticData(words, hint);
      compiler.emit([
        new ConstantDirective(sr, new ReferenceConstant(reference)).comment(`${hint} data`),
      ]);
      compiler.emitStaticCopy(ri, sr, words.length, `copy ${hint}`);
      compiler.deallocateRegister(sr);
    }
    compiler.deallocateRegister(ri);
    return r;
  }

  // Evaluate each value (if there is one) and store it in the data.
  literalExpressions.forEach((literalExpression, i) => {
    // Track whether we need to manually advance ri.
    // emitStaticCopy now advances ri automatically for size > 1.
    let needsIncrement = true;

    if (literalExpression.expression !== undefined) {
      let er = literalExpression.expression.compile(compiler);
      er = compiler.emitConversion(er, literalExpression.expression.concreteType, literalExpression.type);
      if (literalExpression.type.integral || literalExpression.type.isFloat) {
        compiler.emitStaticStore(ri, er, 1, 'store integral');
      }
      else {
        compiler.emitStaticCopy(ri, er, literalExpression.type.size, 'copy non-integral');
        // emitStaticCopy already advanced ri for size > 1.
        if (literalExpression.type.size > 1) {
          needsIncrement = false;
        }
      }
      compiler.deallocateRegister(er);
    }
    else {
      const zr = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(zr, new ImmediateConstant(0)),
      ]);
      compiler.emitStaticStore(ri, zr, literalExpression.type.size);
      compiler.deallocateRegister(zr);
      // emitStaticStore already advanced ri for size > 1.
      if (literalExpression.type.size > 1) {
        needsIncrement = false;
      }
    }

    if (needsIncrement && i < literalExpressions.length - 1) {
      compiler.emitIncrement(ri, literalExpression.type.size, 'next literal expression');
    }
  });

  compiler.deallocateRegister(ri);

  return r;
}

class CharLiteralExpression extends Expression {
  public readonly codePoint: number;

  public constructor(public readonly char: string) {
    super();
    const codePoints = stringToCodePoints(this.char);
    if (codePoints.length !== 1) {
      throw new InternalError(`character literal must be exactly one character: '${char}'`);
    }
    this.codePoint = codePoints[0];
  }

  public substitute(typeTable: TypeTable): Expression {
    return new CharLiteralExpression(this.char).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    return Type.Byte;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ImmediateConstant(this.codePoint)),
    ]);
    return r;
  }

  public toString() {
    return `'${TextData.escape(this.char)}'`;
  }
}

class StringLiteralExpression extends Expression {
  public readonly codePoints: readonly number[];

  public constructor(public readonly text: string) {
    super();
    this.codePoints = stringToCodePoints(this.text);
  }

  public substitute(typeTable: TypeTable): Expression {
    return new StringLiteralExpression(this.text).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    // Return a sized string.
    return new ArrayType(Type.Byte, this.codePoints.length);
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const expressions = this.codePoints.map((c) => {
      const expression = new IntLiteralExpression(c);
      return {
        expression,
        type: Type.Byte,
      };
    });
    return compileLiteralExpressions('string_literal', compiler, expressions, this.isStatic);
  }

  private isStatic: boolean = false;

  public makeStatic(): boolean {
    this.isStatic = true;
    return true;
  }

  public get length(): number {
    return this.codePoints.length;
  }

  public toString() {
    return `"${TextData.escape(this.text)}"`;
  }
}

class ArrayLiteralExpression extends Expression {
  private expressions: Expression[];

  public constructor(expressions: Expression[]) {
    super();
    this.expressions = expressions;
  }

  public substitute(typeTable: TypeTable): Expression {
    return new ArrayLiteralExpression(
      this.expressions.map((e) => e.substitute(typeTable)),
    ).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextualType?: Type): Type {
    // Three cases: we have a contextual type, we have at least 1 expression, or we have neither.
    let elementType: Type | undefined;
    if (contextualType) {
      const cType = contextualType.resolve();
      if (cType instanceof ArrayType) {
        elementType = cType.index();
      }
      else if (cType instanceof SliceType) {
        elementType = cType.index();
      }
      else {
        this.error(context, `expected contextual array or slice type, actual ${contextualType}`);
      }
    }

    // We don't need to typecheck the expressions if there are none.
    if (!this.expressions.length) {
      if (!elementType) {
        this.error(context, `expected contextual array type for empty array`);
        elementType = Type.Error;
      }
      return new ArrayType(elementType, 0);
    }

    // Each element of an array must have the same type; note that, similarly to
    // assignment, we allow conversion.
    const expression = this.expressions[0];
    const expressions = this.expressions.slice(1);

    // Check the first expression.
    const initialElementType = expression.typecheck(context, elementType);
    if (elementType && !initialElementType.isAssignableTo(elementType)) {
      this.error(context, `expected ${elementType}, actual ${initialElementType}`);
    }

    // Prefer the contextual type to the initial element.
    const actualElementType = elementType || initialElementType;

    // Check the rest of the expressions.
    expressions.forEach((expression) => {
      const actualType = expression.typecheck(context, actualElementType);
      if (!actualType.isAssignableTo(actualElementType)) {
        this.error(context, `expected ${actualElementType}, actual ${actualType}`);
      }
    });

    return new ArrayType(actualElementType, this.expressions.length);
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const type = (this.concreteType as ArrayType).index();
    const expressions = this.expressions.map((expression) => {
      return {
        expression,
        type,
      }
    });
    return compileLiteralExpressions('array_literal', compiler, expressions, this.isStatic);
  }

  private isStatic: boolean = false;

  public makeStatic(): boolean {
    this.isStatic = this.expressions.every((e) => e.constant() !== undefined) && (this.concreteType as ArrayType).index().size === 1;
    return this.isStatic;
  }

  public toString() {
    return `[ ${this.expressions.join(', ')} ]`;
  }

  public get length(): number {
    return this.expressions.length;
  }
}

/**
 * Array repeat expression: [value; count]
 * Creates an array with `count` copies of `value`.
 */
class ArrayRepeatExpression extends Expression {
  public constructor(
    private readonly expression: Expression,
    private readonly count: number,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): Expression {
    return new ArrayRepeatExpression(
      this.expression.substitute(typeTable),
      this.count,
    ).at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextualType?: Type): Type {
    // Get expected element type from contextual type if available.
    let elementType: Type | undefined;
    if (contextualType) {
      const cType = contextualType.resolve();
      if (cType instanceof ArrayType) {
        elementType = cType.index();
        // Verify count matches expected array size.
        if (this.count !== cType.length) {
          this.error(context, `expected array of length ${cType.length}, actual ${this.count}`);
        }
      } else if (cType instanceof SliceType) {
        elementType = cType.index();
      } else {
        this.error(context, `expected contextual array or slice type, actual ${contextualType}`);
      }
    }

    // Typecheck the value expression.
    const actualElementType = this.expression.typecheck(context, elementType);
    if (elementType && !actualElementType.isAssignableTo(elementType)) {
      this.error(context, `expected ${elementType}, actual ${actualElementType}`);
    }

    return new ArrayType(elementType || actualElementType, this.count);
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const elementType = (this.concreteType as ArrayType).index();
    // Create array of the same expression repeated `count` times.
    const expressions: { expression: Expression; type: Type }[] = [];
    for (let i = 0; i < this.count; i++) {
      expressions.push({
        expression: this.expression,
        type: elementType,
      });
    }
    return compileLiteralExpressions('array_repeat', compiler, expressions, this.isStatic);
  }

  private isStatic: boolean = false;

  public makeStatic(): boolean {
    this.isStatic = this.expression.constant() !== undefined && (this.concreteType as ArrayType).index().size === 1;
    return this.isStatic;
  }

  public toString() {
    return `[${this.expression}; ${this.count}]`;
  }
}

type MemberLiteralExpression = {
  identifier: string;
  expression: Expression,
}

type MemberExpression = {
  identifier: string,
  expression?: Expression,
  type: Type,
}

class StructLiteralExpression extends Expression {
  private memberExpressions!: readonly MemberExpression[];

  public constructor(
    private readonly type: Type,
    private readonly memberLiteralExpressions: readonly MemberLiteralExpression[]
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): Expression {
    return new StructLiteralExpression(
      this.type.substitute(typeTable),
      this.memberLiteralExpressions.map((m) => {
        return {
          identifier: m.identifier,
          expression: m.expression.substitute(typeTable)
        };
      }),
    ).at(this.location).tag(this.tags)
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    this.type.kindcheck(context, new KindChecker());

    const structType = this.type.resolve();
    if (structType instanceof StructType) {
      // Ensure we have no duplicates.
      const identifiers = this.memberLiteralExpressions.map((m) => m.identifier);
      const duplicateIdentifiers = duplicates(identifiers);
      if (duplicateIdentifiers.length) {
        this.error(context, `duplicate members ${duplicateIdentifiers.join(', ')}`);
      }

      // Check each member. Note that, similarly to assignment, we allow conversion. We
      // are allowed to skip members, so
      this.memberLiteralExpressions.forEach((member) => {
        const structMember = structType.member(member.identifier);
        if (structMember === undefined) {
          this.error(context, `unknown member ${member.identifier}`);
          return;
        }
        const type = member.expression.typecheck(context, structMember.type);
        if (!type.isAssignableTo(structMember.type)) {
          this.error(context, `member ${member.identifier} expected ${structMember.type}, actual ${type}`);
        }
      });

      // Get the members in the correct order; since we are allowed to skip / reorder
      // them when initializing.
      this.memberExpressions = structType.members.map((member) => {
        const memberLiteralExpression = this.memberLiteralExpressions.find((memberLiteralExpression) => {
          return memberLiteralExpression.identifier === member.identifier;
        });
        return {
          identifier: member.identifier,
          expression: memberLiteralExpression?.expression,
          type: member.type,
        };
      });

      return this.type;
    }

    this.error(context, `expected struct type, actual ${this.type}`);
    return Type.Error;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    return compileLiteralExpressions('struct_literal', compiler, this.memberExpressions);
  }

  public toString() {
    return `{ ${this.memberLiteralExpressions.map((m) => `${m.identifier} = ${m.expression}`).join(', ')} }`;
  }
}

class VoidExpression extends Expression {
  public substitute(typeTable: TypeTable): VoidExpression {
    return new VoidExpression().at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    if (contextual && contextual.isConvertibleTo(Type.Void)) {
      return contextual;
    }
    return Type.Void;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const dr = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(dr, new ImmediateConstant(0)),
    ]);
    return dr;
  }

  public constant(): number {
    return 0;
  }

  public toString(): string {
    return `void`;
  }
}

class NullExpression extends Expression {
  public substitute(typeTable: TypeTable): NullExpression {
    return new NullExpression().at(this.location).tag(this.tags);
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    if (!contextual) {
      this.error(context, `expected contextual pointer type for null`);
      return Type.Error;
    }

    const cType = contextual.resolve();
    if (cType instanceof PointerType) {
      return contextual;
    }

    // ArrayType is always sized - only SliceType can be used with null
    if (cType instanceof ArrayType) {
      this.error(context, `expected contextual pointer or slice type for null, actual ${contextual}`);
      return contextual;
    }

    if (cType instanceof SliceType) {
      return contextual;
    }

    this.error(context, `expected contextual pointer or slice type for null, actual ${contextual}`);
    return contextual;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const dr = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(dr, new ImmediateConstant(0)),
    ]);
    return dr;
  }

  public constant(): number {
    return 0;
  }

  public toString(): string {
    return `null`;
  }
}

class SizeofExpression extends Expression {
  public constructor(
    private readonly type: Type,
  ) {
    super();
  }

  public substitute(typeTable: TypeTable): SizeofExpression {
    return new SizeofExpression(
      this.type.substitute(typeTable),
    ).at(this.location);
  }

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    this.type.kindcheck(context, new KindChecker());
    return Type.Byte;
  }

  public constant(): number {
    return this.type.resolve().size;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ImmediateConstant(this.constant())).comment(`${this}`),
    ]);
    return r;
  }

  public toString() {
    return `sizeof ${this.type}`;
  }
}

/**
 * Represents a `new` expression of one of the following forms:
 *
 *
 *    new byte              // Allocate a byte on the heap and set it to 0. Returns a * byte.
 *    new byte 2            // Allocate a byte on the heap and set it to 2. Returns a * byte;
 *
 *    new byte[2]           // Allocate a byte array of length 2 on the heap, set each element to 0. Returns a byte[].
 *    new byte[2] ... 2     // Allocate a byte array of length 2 on the heap, set each element to 2. Returns a byte[].
 *
 *    new byte[] [ 2, 3 ]   // Allocate a byte array of length 2 on the heap, set the elements to 2 and 3. Returns a byte[].
 *    new byte[2] [ 2, 3 ]  // Allocate a byte array of length 2 on the heap, set the elements to 2 and 3. Returns a byte[].
 *
 *    new Pointer { x = 0; y = 1 }; // Allocates a `Pointer` (2 bytes) on the heap. Returns a * Pointer.
 *    new * byte;           // Allocates a * byte on the heap
 *
 */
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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
      return this.type.tag(['.unsafe']);
    }

    // We can safely cast an array (or pointer to array) to a slice.
    if (Type.isSliceConversion(type, this.type)) {
      this.sliceConversion = type;
      return this.type;
    }

    // We can safely cast between integral and float types.
    if (this.type.isFloat && type.integral) {
      this.floatConversion = 'itof';
      return this.type;
    }
    if (this.type.integral && type.isFloat) {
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
    // This treats the address as pointing to array layout: [length][data...]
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
    let tLeft: Type;
    let tRight: Type;

    if (this.left.isNumericLiteral) {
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
        // We can equate numerics (including floats) and pointers.
        const leftOk = tLeft.numeric || tLeft.resolve() instanceof PointerType;
        const rightOk = tRight.numeric || tRight.resolve() instanceof PointerType;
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
      case '&&': {
        // Lazy evaluation.
        //
        // Evaluate left => lr.
        // If zero, jump exit.
        // Evaluate right, move  rr => lr.
        // Exit:
        // Return lr
        const leftType = this.left.concreteType.resolve();
        const lr = this.left.compile(compiler);

        // For slices, extract the pointer for the boolean test.
        let testReg = lr;
        if (leftType instanceof SliceType) {
          testReg = compiler.allocateRegister();
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.LOAD, testReg, lr)).comment('slice pointer for && test'),
          ]);
        }

        const endRef = compiler.generateReference('and_end');
        const r = compiler.allocateRegister();

        compiler.emit([
          new ConstantDirective(r, new ReferenceConstant(endRef)),
          new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, testReg, r)),
        ]);
        compiler.deallocateRegister(r);

        if (testReg !== lr) {
          compiler.deallocateRegister(testReg);
        }

        const rr = this.right.compile(compiler);

        compiler.emitMove(lr, rr);
        compiler.emit([
          new LabelDirective(endRef).comment('end &&'),
        ]);

        compiler.deallocateRegister(rr);

        return lr;
      }

      case '||': {
        // Lazy evaluation.
        //
        // Eavluate left => lr.
        // If non-zero, jump exit.
        // Evaluate right, move rr => lr.
        // Exit:
        // Return lr
        const leftType = this.left.concreteType.resolve();
        const lr = this.left.compile(compiler);

        // For slices, extract the pointer for the boolean test.
        let testReg = lr;
        if (leftType instanceof SliceType) {
          testReg = compiler.allocateRegister();
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.LOAD, testReg, lr)).comment('slice pointer for || test'),
          ]);
        }

        const endRef = compiler.generateReference('or_end');
        const r = compiler.allocateRegister();

        compiler.emit([
          new ConstantDirective(r, new ReferenceConstant(endRef)),
          new InstructionDirective(Instruction.createOperation(Operation.JNZ, undefined, testReg, r)),
        ]);
        compiler.deallocateRegister(r);

        if (testReg !== lr) {
          compiler.deallocateRegister(testReg);
        }

        const rr = this.right.compile(compiler);

        compiler.emitMove(lr, rr);
        compiler.emit([
          new LabelDirective(endRef),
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

  public static build(left: Expression, tail: [BinaryOperator, Expression][]): Expression {
    return tail.reduce((left, [op, right]) => {
      return new BinaryExpression(op, left, right);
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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
        if (type.isConvertibleTo(Type.Void)) {
          this.error(context, `expected non-void type, actual ${type}`);
        }

        // We can't take the address of something that isn't assignable.
        if (!this.expression.assignable) {
          this.error(context, `expected assignable expression`);
        }

        // Otherwise we can take the address of anything,
        // and we know that the pointer is not null.
        return new PointerType(type).tag(['.notnull']);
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
        // Compile as `0 - e`.
        const er = this.expression.compile(compiler);
        const zr = compiler.allocateRegister();
        const isFloat = this.expression.concreteType.isFloat;
        compiler.emit([
          new ConstantDirective(zr, new ImmediateConstant(0)).comment(`${this}`),
          new InstructionDirective(Instruction.createOperation(isFloat ? Operation.FSUB : Operation.SUB, er, zr, er)),
        ]);
        compiler.deallocateRegister(zr);
        return er;
      }
      case '!': {
        const exprType = this.expression.concreteType.resolve();
        let er = this.expression.compile(compiler);

        // For compound types like slices, extract the presence component.
        const boolTest = exprType.booleanTest();
        if (boolTest && boolTest.offset > 0) {
          compiler.emitIncrement(er, boolTest.offset, 'boolean test offset');
        }
        // For slices, we need to load the pointer value (first word).
        if (exprType instanceof SliceType) {
          compiler.emit([
            new InstructionDirective(Instruction.createOperation(Operation.LOAD, er, er)).comment('slice pointer for boolean test'),
          ]);
        }

        // We want !0 == 1, and !(non-zero) == 0. This is exactly the semantics of `EQ`.
        const r = compiler.allocateRegister();
        compiler.emit([
          new ConstantDirective(r, new ImmediateConstant(0)).comment(`${this}`),
          new InstructionDirective(Instruction.createOperation(Operation.EQ, r, r, er)),
        ]);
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

        if (exprType instanceof SliceType) {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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
      if (!returnType.integral && !returnType.isFloat && !returnType.isConvertibleTo(Type.Void)) {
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

  public toString() {
    const args = this.argumentExpressions.join(', ');
    return `${this.expression}(${args})`;
  }
}
writeOnce(CallExpression, 'argumentTypes');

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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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

  public typecheck(context: TypeChecker, contextual?: Type): Type {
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
    const condType = this.condition.concreteType.resolve();
    const cr = this.condition.compile(compiler, lvalue);

    // For slices, extract the pointer for the boolean test.
    let testReg = cr;
    if (condType instanceof SliceType) {
      testReg = compiler.allocateRegister();
      compiler.emit([
        new InstructionDirective(Instruction.createOperation(Operation.LOAD, testReg, cr)).comment('slice pointer for ?: test'),
      ]);
    }

    const elseRef = compiler.generateReference('cond_else');
    const endRef = compiler.generateReference('cond_end');
    let r = compiler.allocateRegister();

    compiler.emit([
      new ConstantDirective(r, new ReferenceConstant(elseRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JZ, undefined, testReg, r)),
    ]);
    compiler.deallocateRegister(r);

    if (testReg !== cr) {
      compiler.deallocateRegister(testReg);
    }

    const ir = this.ifExpression.compile(compiler, lvalue);

    compiler.emitMove(cr, ir);
    compiler.deallocateRegister(ir);
    r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ReferenceConstant(endRef)),
      new InstructionDirective(Instruction.createOperation(Operation.JMP, undefined, r)),
    ]);
    compiler.deallocateRegister(r);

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

  public toString() {
    return `(${this.condition}) ? (${this.ifExpression}) : (${this.elseExpression})`;
  }

  public static build(left: Expression, tail: [Expression, Expression][]) {
    return tail.reduce((left, [ifExpression, elseExpression]) => {
      return new ConditionalExpression(left, ifExpression, elseExpression);
    }, left);
  }
}

[IdentifierExpression,
  IntLiteralExpression, FloatLiteralExpression, CharLiteralExpression, StringLiteralExpression, BoolLiteralExpression,
  BinaryExpression, UnaryExpression,
  CallExpression,
  DotExpression, ArrowExpression, IndexExpression, SliceExpression, SuffixExpression,
  ConditionalExpression,
  CastExpression, NewExpression, NewArrayExpression,
  NullExpression, VoidExpression,
  ArrayLiteralExpression, ArrayRepeatExpression, StructLiteralExpression,
  SizeofExpression,
].forEach((expressionClass) => {
  const typecheck = expressionClass.prototype.typecheck;
  expressionClass.prototype.typecheck = function (this: Expression, context: TypeChecker, contextual?: Type): Type {
    const type = typecheck.call(this, context, contextual);
    this.concreteType = type.resolve();
    return type;
  };
});

export {
  ArrayLiteralExpression, ArrayRepeatExpression, ArrowExpression, BinaryExpression, BoolLiteralExpression, CallExpression, CastExpression, CharLiteralExpression, ConditionalExpression, DotExpression, Expression,
  FloatLiteralExpression, IdentifierExpression, IndexExpression, IntLiteralExpression, NewArrayExpression, NewExpression, NullExpression, SizeofExpression, SliceExpression, StringLiteralExpression, StructLiteralExpression, SuffixExpression, UnaryExpression, VoidExpression
};

