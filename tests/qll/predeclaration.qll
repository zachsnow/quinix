// @expect: 7
// A pre-declaration in one namespace block and the definition in another resolve to the definition.
namespace n {
  function f(x: byte): byte;
  function h(): byte { return f(3); }
}
namespace n {
  function f(x: byte): byte { return x + 4; }
}
function main(): byte {
  return n::h();
}
