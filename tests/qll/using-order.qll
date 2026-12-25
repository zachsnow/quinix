// @expect: 3
// Declarations may depend on a namespace whose `using` comes later.
namespace first {
  type x = second::u;
  function f(): byte { var value: x = 3; return value; }
}
namespace second {
  namespace inner { type t = byte; }
  using inner ;
  type u = t;
}
function main(): byte { return first::f(); }
