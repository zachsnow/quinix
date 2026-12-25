// @expect: 7
// A `null` slice is falsy and empty wherever it is used.
type named = struct { value: byte; name: byte[]; };
function length(s: byte[]): byte {
  return s ? 100 : len s;
}
function nothing(): byte[] {
  return null;
}
function main(): byte {
  var local: byte[] = null;
  var data: byte[3];
  var assigned: byte[] = data;
  assigned = null;
  var member = named { value = 7, name = null };
  var conditional: byte[] = data;
  conditional = local ? conditional : null;
  return member.value + length(local) + length(null) + length(nothing()) +
    length(assigned) + length(member.name) + length(conditional);
}
