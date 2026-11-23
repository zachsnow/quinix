// @expect: 63
// Integer literals in float context and constant `<float>` casts produce floats (C12).
global G: float = 3;
global H: float = <float>4;
function main(): byte {
  var f: float = 3;
  var g: float = 3.0f;
  var a: float[2] = [1, 2];
  var n: int = -2;
  var big: byte = 0xffffffff;
  var r: byte = 0;
  if (f == g) { r = r + 1; }
  if (G == g) { r = r + 2; }
  if (H == 4.0f) { r = r + 4; }
  if (a[0] + a[1] == f) { r = r + 8; }
  if (<float>n == -2.0f) { r = r + 16; }
  if (<float>big > 0.0f) { r = r + 32; }
  return r;
}
