// @expect: 47
// Valid slices, including re-slicing up to capacity and empty slices.
function main(): byte {
  var a: byte[4] = [1, 2, 3, 4];
  var s = a[1:2];
  var t = s[0:3];
  var e = a[4:];
  var f = s[1:1];
  return len s * 10 + len t * 10 + t[2] + len e + len f + cap t;
}
