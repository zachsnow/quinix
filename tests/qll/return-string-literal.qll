// @expect: 104
// A returned string literal must not dangle (C6).
function name(): string { return "hello"; }
function clobber(): byte { var junk: byte[8] = [0,0,0,0,0,0,0,0]; return junk[0]; }
function main(): byte {
  var s = name();
  clobber();
  return s[0];
}
