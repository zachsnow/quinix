// @expect: 14
// The repeated value is evaluated once.
type two = struct { x: byte; y: byte; };
global count: byte = 0;
global table: two[2] = [two { x = 1, y = 2 }; 2];
function next(): byte {
  count = count + 1;
  return count;
}
function main(): byte {
  var a: byte[3] = [next(); 3];
  var b: two[3] = [two { x = next(), y = 4 }; 3];
  return count + a[2] + b[2].x + b[2].y + table[1].x + table[1].y + (count == 2 && a[0] == a[2] ? 2 : 0);
}
