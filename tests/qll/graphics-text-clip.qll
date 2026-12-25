// @expect: 0
// @libs: graphics
// @cycles: 1000000
// Text that is partly or entirely outside the framebuffer is clipped: it
// neither wraps to the other edge nor writes past the last row.

// Draw "#" at (x, y) on a 16x16 framebuffer in the middle of a larger buffer.
// Returns whether exactly the visible pixels were drawn.
function check(x: byte, y: byte, columns: byte, rows: byte): bool {
  var pixels: byte[768];
  var fb = graphics::framebuffer {
    pixels = &pixels[256],
    width = 16,
    height = 16,
  };
  graphics::font::draw_string(&fb, x, y, "#", 1, 2);

  var count: byte = 0;
  for (var i: byte = 0; i < 768; i = i + 1) {
    if (pixels[i] != 0) {
      if (i < 256 || i >= 512) {
        return false;
      }
      count = count + 1;
    }
  }
  return count == columns * rows;
}

function main(): byte {
  if (!check(8, 8, 8, 8)) {
    return 1;
  }
  if (!check(12, 0, 4, 8)) {
    return 2;
  }
  if (!check(0, 12, 8, 4)) {
    return 3;
  }
  if (!check(-4, 0, 4, 8)) {
    return 4;
  }
  if (!check(0, -4, 8, 4)) {
    return 5;
  }
  if (!check(16, 16, 0, 0)) {
    return 6;
  }
  return 0;
}
