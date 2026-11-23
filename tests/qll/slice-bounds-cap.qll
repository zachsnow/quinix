// @expect: 0xe0000001
// Re-slicing a slice past its capacity is a bounds error (C4).
function main(): byte {
  var a: byte[4] = [1, 2, 3, 4];
  var s = a[1:2];
  var t = s[0:4];
  return len t;
}
