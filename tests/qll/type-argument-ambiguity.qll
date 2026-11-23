// @expect: 21
// `g(a < b, c > d)` parses as two comparisons, not a type-argument list (C14).
function g(x: bool, y: bool): byte { return <byte>x * 10 + <byte>y + 10; }
function id<T>(t: T): T { return t; }
function main(): byte {
  var a: byte = 1; var b: byte = 2; var c: byte = 3; var d: byte = 4;
  var f = id<byte>;
  return g(a < b, c > d) + id<byte>(0) + f(0) + g(a > b, c < d) - 10;
}
