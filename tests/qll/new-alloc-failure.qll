// @expect: 7
// @libs: alloc
// A failed single-object `new` returns null without writing to address 0.
type big = struct { data: byte[0x1000000]; };
function main(): byte {
  var p = new big;
  if (p != null) {
    return 1;
  }
  var q = new byte = 7;
  return *q;
}
