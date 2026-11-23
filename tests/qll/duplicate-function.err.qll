// @expect-error: duplicate definition of global::f
// Duplicate function definitions are reported during type checking (C9).
function f(): byte { return 1; }
function f(): byte { return 2; }
function main(): byte {
  return f();
}
