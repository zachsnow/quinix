// @expect-error: declaration of global::f does not match previous declaration
// A definition must match its pre-declaration (C9).
function f(x: byte): byte;
function f(): byte { return 1; }
function main(): byte {
  return f();
}
