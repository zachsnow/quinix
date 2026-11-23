// @expect-error: to be assignable
// Members of call results are not assignable (C15).
type point = struct { x: byte; y: byte; };
function f(): point { return point { x = 1, y = 2 }; }
function main(): byte {
  f().x = 1;
  return 0;
}
