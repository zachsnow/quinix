// @expect-error: register-exhaustion.err.qll(6)
// Running out of registers is a located, user-facing error (C17).
function main(): byte {
  var x: byte = 1;
  var y: byte = 2;
  return x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x + (x))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))));
}
