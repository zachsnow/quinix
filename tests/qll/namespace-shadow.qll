// @expect: 21
// Same-named functions, globals, and types in different namespaces do not collide (B2).
namespace a {
  type t = byte;
  global k: t = 1;
  function f(): t { return k; }
}
namespace b {
  type t = struct { v: byte; };
  global k: byte = 2;
  function f(): byte { var x: t = t { v = k }; return x.v * 10; }
}
function main(): byte {
  return <byte>a::f() + b::f();
}
