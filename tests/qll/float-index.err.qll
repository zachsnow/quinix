// @expect-error: index expected integer type, actual float
// Float indices are rejected (C15).
function main(): byte {
  var a: byte[3] = [1, 2, 3];
  var i: float = 1.0f;
  return a[i];
}
