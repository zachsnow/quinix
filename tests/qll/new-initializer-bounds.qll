// @expect: 0xe0000001
// @libs: alloc
// An array initializer must provide every element.
function main(): byte {
  var n = 10;
  var data: byte[3] = [1, 2, 3];
  var s = new byte[n] = data;
  return s[9];
}
