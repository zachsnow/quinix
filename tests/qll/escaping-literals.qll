// @expect: 5
// @libs: alloc
// Constant literals referenced by values that outlive the function are static.
type named = struct { name: string; };
global g: string = null;
function by_cast(b: byte): string {
  return b ? <string>"a" : <string>"bcd";
}
function by_struct(): named {
  return named { name = "a" };
}
function by_pointer(p: * named): void {
  p->name = "a";
}
function by_global(): void {
  g = "a";
}
function by_new(): string[] {
  return new string[2] = ["b", "a"];
}
function clobber(): byte {
  var data: byte[64] = [9; 64];
  return data[3];
}
function main(): byte {
  var n: named;
  by_pointer(&n);
  by_global();
  var c = by_cast(1);
  var s = by_struct();
  var a = by_new();
  clobber();
  return (c[0] == 'a') + (s.name[0] == 'a') + (n.name[0] == 'a') + (g[0] == 'a') + (a[1][0] == 'a');
}
