// @expect: 0
// @libs: graphics
// @cycles: 4000000
// Every outline pixel lies within one pixel of the radius, and a filled circle
// covers its outline and everything inside. Returns the number of the failing case.

function distance_squared(x: byte, y: byte): byte {
  var dx: byte = x > 16 ? x - 16 : 16 - x;
  var dy: byte = y > 16 ? y - 16 : 16 - y;
  return dx * dx + dy * dy;
}

function check(r: byte): bool {
  var outline: byte[1024];
  var filled: byte[1024];
  var a = graphics::framebuffer { pixels = &outline[0], width = 32, height = 32 };
  var b = graphics::framebuffer { pixels = &filled[0], width = 32, height = 32 };
  graphics::clear(&a, 0);
  graphics::clear(&b, 0);
  graphics::circle(&a, 16, 16, r, 1);
  graphics::fill_circle(&b, 16, 16, r, 1);

  var inner: byte = r == 0 ? 0 : (r - 1) * (r - 1);
  var outer: byte = (r + 1) * (r + 1);
  for (var y: byte = 0; y < 32; y = y + 1) {
    for (var x: byte = 0; x < 32; x = x + 1) {
      var d = distance_squared(x, y);
      var on_outline = graphics::get_pixel(&a, x, y) == 1;
      var on_filled = graphics::get_pixel(&b, x, y) == 1;
      if (on_outline && (d < inner || d >= outer || !on_filled)) {
        return false;
      }
      if (on_filled && d >= outer) {
        return false;
      }
      if (d <= inner && !on_filled) {
        return false;
      }
    }
  }
  return graphics::get_pixel(&a, 16 + r, 16) == 1
    && graphics::get_pixel(&a, 16, 16 + r) == 1;
}

function main(): byte {
  if (!check(0)) { return 1; }
  if (!check(1)) { return 2; }
  if (!check(4)) { return 3; }
  if (!check(9)) { return 4; }
  if (!check(14)) { return 5; }
  return 0;
}
