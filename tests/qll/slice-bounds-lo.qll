// @expect: 0xe0000001
// Slicing with lo > hi is a bounds error (C4).
function main(): byte {
  var a: byte[4] = [1, 2, 3, 4];
  var s: byte[] = a;
  var lo: byte = 3;
  var t = s[lo:2];
  return len t;
}
