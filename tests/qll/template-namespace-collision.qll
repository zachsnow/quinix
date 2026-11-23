// @expect: 26
// Template instantiations over same-named types in different namespaces must not collide (C5).
function second<T>(p: T, q: T): T { return q; }
namespace a {
  type t = byte;
  function f(): byte { var u: t = <t>1; var v: t = <t>2; var r = second(u, v); return <byte>r; }
}
namespace b {
  type t = struct { x: byte; y: byte; };
  function f(): byte { var s: t = t { x = 3, y = 4 }; var w: t = t { x = 5, y = 6 }; var k = second(s, w); return k.y; }
}
function main(): byte {
  return a::f() * 10 + b::f();
}
