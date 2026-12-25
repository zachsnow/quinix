// @expect: 6
// @libs: alloc
type list<T> = struct { value: T; next: * list<T>; };
function cons<T>(value: T, next: * list<T>): * list<T> {
  return new list<T> = list<T> { value = value, next = next };
}
function main(): byte {
  var l = cons(1, cons(2, cons<byte>(3, null)));
  var total = 0;
  while (l) {
    total = total + l->value;
    l = l->next;
  }
  return total;
}
