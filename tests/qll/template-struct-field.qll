// @expect: 42
// A generic struct whose member has the bare type parameter as its type.
type box<T> = struct { value: T; };
function main(): byte {
  var b: box<byte> = box<byte> { value = 42 };
  return b.value;
}
