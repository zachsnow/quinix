// @expect: 3
// Recursive types with the same structure are convertible.
type a = struct { value: byte; next: * a; };
type b = struct { value: byte; next: * b; };
function main(): byte {
  var x: a;
  x.value = 3;
  var y: * b = &x;
  return y->value;
}
