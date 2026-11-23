// @expect: 12
// Calls compiled in lvalue position (e.g. `&f(x)->y`, `g(a)[i] = v`) evaluate
// their callee and arguments as rvalues (C15).
type point = struct { x: byte; y: byte; };
function id(p: * point): * point { return p; }
function at(s: byte[], i: byte): byte[] { return s[i:]; }
function main(): byte {
  var p: point = point { x = 3, y = 4 };
  var b: byte = 2;
  var q = &id(&p)->y;
  *q = 7;
  var a: byte[3] = [0, 0, 0];
  at(a, b - 1)[b - 1] = 5;
  return p.y + a[2];
}
