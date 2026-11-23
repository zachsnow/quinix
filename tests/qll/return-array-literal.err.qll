// @expect-error: would reference temporary storage
// A non-constant array literal returned as a slice would dangle (C6).
function f(x: byte): byte[] { return [x, x]; }
function main(): byte {
  return f(1)[0];
}
