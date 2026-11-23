// @expect: 6
// @libs: alloc
// A null-initialized slice global must reserve all of its words.
global a: byte = 1;
global x: byte[] = null;
global b: byte = 2;
global c: byte = 3;
function main(): byte {
  x = new byte[5];
  return a + b + c;
}
