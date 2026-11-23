// @expect: 60
// Constant array literals returned as slices live in static storage (C6);
// otherwise literals are fresh copies on each evaluation.
function digits(): byte[] { return [10, 20, 30]; }
function clobber(): byte { var junk: byte[8] = [0, 0, 0, 0, 0, 0, 0, 0]; return junk[0]; }
function fresh(): byte {
  var a: byte[2] = [1, 2];
  var s: byte[] = a;
  var r = s[0];
  s[0] = 9;
  var b: byte[2] = [1, 2];
  return r + b[0];
}
function main(): byte {
  var d = digits();
  clobber();
  return d[0] + d[1] + d[2] - fresh() - fresh() + 4;
}
