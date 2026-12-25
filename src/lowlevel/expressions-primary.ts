import { ConstantDirective, ImmediateConstant, ReferenceConstant, TextData } from '@/assembly/assembly';
import { Immediate } from '@/lib/types';
import { Register } from '@/vm/instructions';
import { duplicates, InternalError, stringToCodePoints, writeOnce } from '@/lib/util';
import { Compiler, StorageCompiler } from './compiler';
import { TypeTable } from './tables';
import { KindChecker, TypeChecker } from './typechecker';
import { ArrayType, PointerType, SliceType, SLICE_DESCRIPTOR_SIZE, StructType, TemplateType, Type } from './types';
import type { Storage } from './types';
import { Expression } from './expressions-base';

///////////////////////////////////////////////////////////////////////
// Identifiers, literals, and other primary expressions.
// See `expressions-base.ts` for the register naming convention.
///////////////////////////////////////////////////////////////////////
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

  protected check(context: TypeChecker, contextual?: Type): Type {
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
      this.qualifiedIdentifier = TemplateType.mangle(qualifiedIdentifier, this.typeArgs);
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
      return cType.extendInstantiators((ctx, k, instantiatedType, bindings) => {
        const typeArgs = cType.typeVariables.map((tv) => bindings.get(tv).value);
        this.instantiated = true;
        this.qualifiedIdentifier = TemplateType.mangle(qualifiedIdentifier, typeArgs);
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

  protected check(context: TypeChecker, contextualType?: Type): Type {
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

  protected check(context: TypeChecker, contextualType?: Type): Type {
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

  protected check(context: TypeChecker, contextualType?: Type): Type {
    // If we contextually know we want a specific integer type, let's use that.
    if (contextualType && contextualType.isInteger) {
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
 * Returns the words of a value of the given type initialized with the given
 * expression, or `undefined` if they are not known at compile time.
 */
function constantInitializerWords(type: Type, expression: Expression): number[] | undefined {
  if (type.integral || type.isFloat) {
    const constant = expression.constant();
    return constant === undefined ? undefined : [constant];
  }

  // The address of a slice's data isn't known until assembly, unless it is null.
  if (SliceType.isSliceLike(type) && expression.constant() === 0) {
    return new Array(type.size).fill(0);
  }
  if (Type.isSliceConversion(expression.concreteType, type)) {
    return;
  }
  return expression.constantWords();
}

/**
 * Returns the words of the given literal expressions if they are all
 * compile-time constants, and `undefined` otherwise.
 */
function constantLiteralWords(literalExpressions: readonly LiteralExpression[]): number[] | undefined {
  const words: number[] = [];
  for (const literalExpression of literalExpressions) {
    const literalWords = literalExpression.expression ?
      constantInitializerWords(literalExpression.type, literalExpression.expression) :
      new Array<number>(literalExpression.type.size).fill(0);
    if (literalWords === undefined) {
      return;
    }
    literalWords.forEach((word) => words.push(word));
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

/**
 * Implements `escapeReferences` for literals; see `Expression.escape`.
 */
function escapeLiteralExpressions(literalExpressions: readonly LiteralExpression[]): boolean {
  // Visit every expression, even once we know the answer.
  return literalExpressions.map(({ expression, type }) => {
    return expression === undefined || expression.escape(type);
  }).every((escapes) => escapes);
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

  protected check(context: TypeChecker, contextual?: Type): Type {
    return Type.Byte;
  }

  public compile(compiler: Compiler, lvalue?: boolean): Register {
    const r = compiler.allocateRegister();
    compiler.emit([
      new ConstantDirective(r, new ImmediateConstant(this.codePoint)),
    ]);
    return r;
  }

  public constant(): Immediate {
    return this.codePoint;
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

  protected check(context: TypeChecker, contextual?: Type): Type {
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

  public constantWords(): number[] {
    return [...this.codePoints];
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

  protected check(context: TypeChecker, contextualType?: Type): Type {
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
    return compileLiteralExpressions('array_literal', compiler, this.literalExpressions, this.isStatic);
  }

  private get literalExpressions(): LiteralExpression[] {
    const type = (this.concreteType as ArrayType).index();
    return this.expressions.map((expression) => {
      return { expression, type };
    });
  }

  public constantWords(): number[] | undefined {
    return constantLiteralWords(this.literalExpressions);
  }

  private isStatic: boolean = false;

  public makeStatic(): boolean {
    this.isStatic = this.constantWords() !== undefined;
    return this.isStatic;
  }

  public escapeReferences(): boolean {
    return escapeLiteralExpressions(this.literalExpressions);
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

  protected check(context: TypeChecker, contextualType?: Type): Type {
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
    if (!this.count || this.constantWords() !== undefined) {
      return compileLiteralExpressions('array_repeat', compiler, this.literalExpressions, this.isStatic);
    }
    if (!(compiler instanceof StorageCompiler)) {
      throw new InternalError(`expected storage when compiling array repeat expression`);
    }

    // Evaluate the value once, and then store `count` copies of it.
    const elementType = this.elementType;
    const identifier = compiler.generateIdentifier('array_repeat');
    compiler.allocateStorage(identifier, this.concreteType.size);

    let er = this.expression.compile(compiler);
    er = compiler.emitConversion(er, this.expression.concreteType, elementType);

    const dr = compiler.allocateRegister();
    compiler.emitIdentifier(identifier, 'local', dr, false);
    if (elementType.integral || elementType.isFloat) {
      compiler.emitStaticStore(dr, er, this.count, 'array repeat');
    }
    else {
      const cr = compiler.allocateRegister();
      compiler.emit([
        new ConstantDirective(cr, new ImmediateConstant(this.count)).comment('array repeat count'),
      ]);
      compiler.emitRepeatedCopy(dr, er, elementType.size, cr, 'array repeat');
      compiler.deallocateRegister(cr);
    }
    compiler.deallocateRegister(er);

    compiler.emitIdentifier(identifier, 'local', dr, false);
    return dr;
  }

  private get elementType(): Type {
    return (this.concreteType as ArrayType).index();
  }

  private get literalExpressions(): LiteralExpression[] {
    return new Array<LiteralExpression>(this.count).fill({ expression: this.expression, type: this.elementType });
  }

  public constantWords(): number[] | undefined {
    return constantLiteralWords(this.literalExpressions);
  }

  private isStatic: boolean = false;

  public makeStatic(): boolean {
    this.isStatic = this.constantWords() !== undefined;
    return this.isStatic;
  }

  public escapeReferences(): boolean {
    return this.expression.escape(this.elementType);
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

  protected check(context: TypeChecker, contextual?: Type): Type {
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

  public constantWords(): number[] | undefined {
    return constantLiteralWords(this.memberExpressions);
  }

  public makeStatic(): boolean {
    return false;
  }

  public escapeReferences(): boolean {
    return escapeLiteralExpressions(this.memberExpressions);
  }

  public toString() {
    return `{ ${this.memberLiteralExpressions.map((m) => `${m.identifier} = ${m.expression}`).join(', ')} }`;
  }
}

class VoidExpression extends Expression {
  public substitute(typeTable: TypeTable): VoidExpression {
    return new VoidExpression().at(this.location).tag(this.tags);
  }

  protected check(context: TypeChecker, contextual?: Type): Type {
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

  protected check(context: TypeChecker, contextual?: Type): Type {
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
    if (this.concreteType instanceof SliceType) {
      // Slices are represented by the address of their descriptor.
      const reference = compiler.emitStaticData(new Array(SLICE_DESCRIPTOR_SIZE).fill(0), 'null_slice');
      compiler.emit([
        new ConstantDirective(dr, new ReferenceConstant(reference)).comment('null slice'),
      ]);
      return dr;
    }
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

  protected check(context: TypeChecker, contextual?: Type): Type {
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

export {
  ArrayLiteralExpression, ArrayRepeatExpression, BoolLiteralExpression, CharLiteralExpression, FloatLiteralExpression, IdentifierExpression, IntLiteralExpression, NullExpression, SizeofExpression, StringLiteralExpression, StructLiteralExpression, VoidExpression, constantInitializerWords, floatToInt,
};
