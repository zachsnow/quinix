// @expect: 1
// `else if` conditions are tested in source order.
function classify(x: byte): byte {
  if (x > 100) {
    return 0;
  } else if (x > 1) {
    return 1;
  } else if (x > 2) {
    return 2;
  } else {
    return 3;
  }
}
function main(): byte {
  return classify(5);
}
