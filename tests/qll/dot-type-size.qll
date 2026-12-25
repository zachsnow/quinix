// @expect: 7
// `type.member` has the size of the member.
type inner = struct { data: byte[4]; };
type outer = struct { data: inner.data; value: byte; };
function main(): byte {
  var o: outer;
  o.value = 7;
  o.data[1] = 1;
  return o.value;
}
