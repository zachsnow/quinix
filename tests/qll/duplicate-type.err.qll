// @expect-error: duplicate type global::t
// Duplicate type declarations are reported (C9).
type t = byte;
type t = byte;
function main(): byte {
  var x: t = <t>1;
  return <byte>x;
}
