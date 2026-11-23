// @expect-error: expected (byte[0x05]) => byte, actual (byte[]) => byte
// Function types do not unify array and slice parameters (C3).
function g(s: byte[]): byte { return len s; }
function main(): byte {
  var h: (byte[5]) => byte = g;
  var a: byte[5] = [9, 9, 9, 9, 9];
  return h(a);
}
