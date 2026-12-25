// @expect: 15
// @libs: alloc
type one = struct { x: byte; };
type two = struct { x: byte; y: byte; };
type buffer = byte[8];
function main(): byte {
  var single = new one = one { x = 5 };             // Single-word struct.
  var floats = new float[3] ... 1.5f;               // Float ellipsis.
  var none = new two[0] ... two { x = 1, y = 1 };   // Zero-length structural ellipsis.
  var aliased = new buffer;                         // Alias for an array.
  return single->x + <byte>(floats[2] * 2.0f) - len none + len aliased - 1;
}
