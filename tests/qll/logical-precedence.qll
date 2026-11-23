// @expect: 1
// `&&` binds more tightly than `||` (C8).
function main(): byte {
  var t: bool = true;
  var f: bool = false;
  if (t || f && f) { return 1; }
  return 0;
}
