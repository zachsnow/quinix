// @expect: 0xe0000001
// Slicing past the end of an array is a bounds error (C4).
function main(): byte {
  var a: byte[2] = [1, 2];
  var s = a[0:50];
  return len s;
}
