// @expect-error: ambiguous identifier f
// Identifiers visible through multiple usings are ambiguous (B2).
namespace a { function f(): byte { return 1; } }
namespace b { function f(): byte { return 2; } }
namespace c {
  using global::a;
  using global::b;
  function g(): byte { return f(); }
}
function main(): byte {
  return c::g();
}
