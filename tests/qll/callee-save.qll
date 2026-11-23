// @expect: 81
// Callee-save registers must be restored on return (C1). Both functions
// use more registers than there are caller-save registers.
function g(): byte {
  var x: byte = 1;
  return x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x))))))))))))))))))))))))))))))))))))))));
}

function main(): byte {
  var x: byte = 1;
  return x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (g()))))))))))))))))))))))))))))))))))))))));
}
