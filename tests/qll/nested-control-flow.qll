// @expect: 1
// Deeply nested control flow does not hold registers across bodies (C17).
function main(): byte {
  var x: byte = 1;
  var n: byte = 0;
  if (x == 1) { for (var i38: byte = 0; i38 < 1; i38 = i38 + 1) { while (n < 100) { if (x == 1) { for (var i35: byte = 0; i35 < 1; i35 = i35 + 1) { while (n < 100) { if (x == 1) { for (var i32: byte = 0; i32 < 1; i32 = i32 + 1) { while (n < 100) { if (x == 1) { for (var i29: byte = 0; i29 < 1; i29 = i29 + 1) { while (n < 100) { if (x == 1) { for (var i26: byte = 0; i26 < 1; i26 = i26 + 1) { while (n < 100) { if (x == 1) { for (var i23: byte = 0; i23 < 1; i23 = i23 + 1) { while (n < 100) { if (x == 1) { for (var i20: byte = 0; i20 < 1; i20 = i20 + 1) { while (n < 100) { if (x == 1) { for (var i17: byte = 0; i17 < 1; i17 = i17 + 1) { while (n < 100) { if (x == 1) { for (var i14: byte = 0; i14 < 1; i14 = i14 + 1) { while (n < 100) { if (x == 1) { for (var i11: byte = 0; i11 < 1; i11 = i11 + 1) { while (n < 100) { if (x == 1) { for (var i8: byte = 0; i8 < 1; i8 = i8 + 1) { while (n < 100) { if (x == 1) { for (var i5: byte = 0; i5 < 1; i5 = i5 + 1) { while (n < 100) { if (x == 1) { for (var i2: byte = 0; i2 < 1; i2 = i2 + 1) { while (n < 100) { if (x == 1) { n = n + 1; } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } } break; } } }
  return n;
}
