// @expect: 0
// @libs: std, alloc
// @cycles: 5000000
// Library functions that allocate report failure instead of halting.
function main(): byte {
  var a = new byte[0x9000];
  if (len a != 0x9000) {
    return 1;
  }
  if (len std::str::concat(a, a) != 0) {
    return 2;
  }

  var v: std::vector<byte> = a;
  if (std::vector::add(&v, 1)) {
    return 3;
  }
  if (len v != 0x9000) {
    return 4;
  }

  var source: byte[3] = [1, 2, 3];
  var destination: byte[3];
  std::unsafe_copy(&destination[0], &source[0], 3);
  if (destination[2] != 3) {
    return 5;
  }
  return 0;
}
