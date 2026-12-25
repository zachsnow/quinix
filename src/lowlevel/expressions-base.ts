import { AssemblyProgram } from '@/assembly/assembly';
import { Immediate } from '@/lib/types';
import { Register } from '@/vm/instructions';
import { Syntax, writeOnce } from '@/lib/util';
import { Compiler } from './compiler';
import { TypeTable } from './tables';
import { TypeChecker } from './typechecker';
import { ArrayType, Type } from './types';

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
  public typecheck(context: TypeChecker, contextualType?: Type): Type {
    const type = this.check(context, contextualType);
    this.concreteType = type.resolve();
    return type;
  }

  /**
   * Implements type checking for a specific kind of expression; called by
   * `typecheck`, which records the resolved `concreteType`.
   */
  protected abstract check(context: TypeChecker, contextualType?: Type): Type;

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
   * Returns the words of the compile-time value of this multi-word expression
   * (an array or struct literal), if there is one.
   */
  public constantWords(): number[] | undefined {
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

  /**
   * Requests that this expression's value, once converted to the given type,
   * be usable after the current function returns: constant literals that it
   * references through a slice are placed in static storage. Returns `false`
   * if the value is known to reference temporary (frame) storage.
   *
   * @param type the type of the escaping value.
   */
  public escape(type: Type): boolean {
    // We'll have already reported an error.
    if (this.concreteType.err) {
      return true;
    }
    if (this.concreteType instanceof ArrayType && Type.isSliceConversion(this.concreteType, type)) {
      return this.makeStatic();
    }
    return this.escapeReferences();
  }

  /**
   * Implements `escape` for the references within this expression's own value.
   */
  public escapeReferences(): boolean {
    return true;
  }
}
writeOnce(Expression, 'concreteType');

export {
  Expression,
};
