// @expect-error: would reference temporary storage
type named = struct { name: string; };
function f(x: byte): named {
  return named { name = [x, x] };
}
function main(): byte {
  return len f(1).name;
}
