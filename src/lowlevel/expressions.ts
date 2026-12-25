///////////////////////////////////////////////////////////////////////
// Expressions.
//
// The expression classes are split across:
//   expressions-base.ts       the `Expression` base class
//   expressions-primary.ts    identifiers, literals, null/void/sizeof
//   expressions-new.ts        `new` expressions
//   expressions-operators.ts  cast, binary, unary, conditional
//   expressions-suffix.ts     call, member, index, slice
///////////////////////////////////////////////////////////////////////
export { Expression } from './expressions-base';
export { ArrayLiteralExpression, ArrayRepeatExpression, BoolLiteralExpression, CharLiteralExpression, FloatLiteralExpression, IdentifierExpression, IntLiteralExpression, NullExpression, SizeofExpression, StringLiteralExpression, StructLiteralExpression, VoidExpression, constantInitializerWords } from './expressions-primary';
export { NewArrayExpression, NewExpression } from './expressions-new';
export { BinaryExpression, CastExpression, ConditionalExpression, UnaryExpression } from './expressions-operators';
export { ArrowExpression, CallExpression, DotExpression, IndexExpression, SliceExpression, SuffixExpression } from './expressions-suffix';
