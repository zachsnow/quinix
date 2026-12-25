// @expect-error: does not fit in 32 bits
function main(): byte {
  return 0x100000000;
}
