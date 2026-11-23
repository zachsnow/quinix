// @expect-error: duplicate definition of x
function main(): byte {
  var x: byte = 1;
  var x: byte = 2;
  return x;
}
