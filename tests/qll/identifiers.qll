// @expect: 10
// Identifiers may start with (or consist entirely of) keywords and literals.
type Info = struct { Infinite: byte; };
function trueish(typevar: byte): byte {
  return ( typevar + 1 );
}
function main(): byte {
  var Info = Info { Infinite = 1 };
  var if1: byte = 2;
  var toString: byte = 3;
  var constructor = trueish(3);
  return Info.Infinite + if1 + toString + constructor;
}
