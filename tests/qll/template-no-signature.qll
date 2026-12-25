// @expect: 21
// Instantiations are distinct even if the type arguments aren't in the signature.
type point = struct { x: byte; y: byte; };
function size<T>(): byte {
  return sizeof T;
}
function main(): byte {
  return size<byte>() + size<point>() * 10;
}
