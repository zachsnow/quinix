// @expect-error: duplicate definition of global::n::g
// Duplicates in separate blocks of the same namespace are reported, not an internal error (C9).
namespace n {
  global g: byte = 1;
}
namespace n {
  global g: byte = 2;
}
function main(): byte {
  return n::g;
}
