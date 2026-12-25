// @expect-error: would reference temporary storage
function f(): byte[] {
  var data: byte[3];
  return data[:];
}
function main(): byte {
  return len f();
}
