// @expect-error: expected slice or pointer type, actual byte[0x03]
// Fixed-size arrays cannot be deleted (C7).
function main(): byte {
  var a: byte[3] = [1, 2, 3];
  delete a;
  return 0;
}
