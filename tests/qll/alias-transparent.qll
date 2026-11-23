// @expect: 100
// Type aliases are transparent for assignment, arguments, and returns (C13).
type meters = byte;
type feet = byte;
function main(): byte {
  var m: meters = 100;
  var f: feet = m;
  var b: byte = f;
  return b;
}
