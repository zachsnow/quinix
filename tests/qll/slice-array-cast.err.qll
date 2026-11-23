// @expect-error: expected convertible to byte[0x05], actual byte[]
// A slice cannot be cast to a fixed-size array (C3).
function main(): byte {
  var a: byte[5] = [1, 2, 3, 4, 5];
  var s: byte[] = a;
  var b: byte[5] = <byte[5]>s;
  return b[1];
}
