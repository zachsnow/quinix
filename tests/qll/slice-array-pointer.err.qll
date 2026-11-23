// @expect-error: expected * byte[], actual * byte[0x05]
// `* T[N]` is not convertible to `* T[]` (C3).
function f(p: * byte[]): byte {
  return len *p;
}
function main(): byte {
  var a: byte[5] = [10, 20, 30, 40, 50];
  return f(&a);
}
