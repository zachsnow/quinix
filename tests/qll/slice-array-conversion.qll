// @expect: 23
// Top-level array-to-slice conversions: argument, pointer argument, cast, return.
function first(s: byte[]): byte {
  return s[0] + len s;
}
function view(a: * byte[3]): byte[] {
  return a;
}
function main(): byte {
  var a: byte[3] = [10, 20, 30];
  var s = <byte[]>a;
  var t = view(&a);
  return first(a) - 3 + first(&a) - 3 + s[2] - t[1] - t[0] + len s;
}
