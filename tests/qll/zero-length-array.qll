// @expect: 5
// Zero-length arrays compile (C10).
type buffer = struct {
  length: byte;
  data: byte[0];
};
function main(): byte {
  var a: byte[0];
  var b: byte[0] = [];
  var s: byte[] = a;
  var e: byte[] = [];
  var buf: buffer = buffer { length = 5 };
  return len a + len b + len s + len e + buf.length + sizeof buffer - 1;
}
