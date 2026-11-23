// @expect: 14
// Array literal elements and both `?:` branches take the contextual type (C11).
function pick(c: bool): int {
  return c ? 1 : -1;
}
function main(): byte {
  var a: int[3] = [1, -2, 3];
  var c: bool = true;
  var x: int = c ? 10 : -1;
  var y: int = !c ? 1 : -1;
  var z = c ? 4 : x;
  return <unsafe byte>(a[0] + a[1] + a[2] + x + y + z + pick(false) + pick(true) - 1);
}
