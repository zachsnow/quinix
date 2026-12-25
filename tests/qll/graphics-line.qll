// @expect: 0
// @libs: graphics
// @cycles: 1000000
// Lines in every direction terminate and draw one pixel per step along the
// longer axis, including both endpoints. Returns the number of the failing case.

function check(x0: byte, y0: byte, x1: byte, y1: byte, expected: byte): bool {
  var pixels: byte[256];
  var fb = graphics::framebuffer {
    pixels = &pixels[0],
    width = 16,
    height = 16,
  };
  graphics::clear(&fb, 0);
  graphics::line(&fb, x0, y0, x1, y1, 1);

  var count: byte = 0;
  for (var i: byte = 0; i < 256; i = i + 1) {
    count = count + pixels[i];
  }
  return count == expected
    && graphics::get_pixel(&fb, x0, y0) == 1
    && graphics::get_pixel(&fb, x1, y1) == 1;
}

function main(): byte {
  if (!check(2, 3, 12, 7, 11)) { return 1; }
  if (!check(12, 7, 2, 3, 11)) { return 2; }
  if (!check(2, 7, 12, 3, 11)) { return 3; }
  if (!check(12, 3, 2, 7, 11)) { return 4; }
  if (!check(3, 2, 7, 12, 11)) { return 5; }
  if (!check(7, 12, 3, 2, 11)) { return 6; }
  if (!check(7, 2, 3, 12, 11)) { return 7; }
  if (!check(3, 12, 7, 2, 11)) { return 8; }
  if (!check(0, 0, 15, 15, 16)) { return 9; }
  return 0;
}
