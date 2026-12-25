// @expect: 7
// Generated labels don't clash when one function's name extends another's.
function b(): byte { return 1; }
function foo(): byte {
  if (false) { }
  for (var i = 0; i < 1; i = i + 1) { }
  while (false) { b(); }
  while (false) { b(); }
  return 1;
}
function foo_while(): byte {
  return b() + b() + b() + b() + b() + b();
}
function main(): byte {
  return foo() + foo_while();
}
