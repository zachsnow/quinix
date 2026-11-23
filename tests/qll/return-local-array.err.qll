// @expect-error: would reference temporary storage
// A local array returned as a slice would dangle.
function f(): byte[] {
  var a: byte[2] = [1, 2];
  return a;
}
function main(): byte {
  return f()[0];
}
