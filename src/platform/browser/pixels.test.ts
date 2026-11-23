import { argbToRgbaBytes } from './pixels';

describe('argbToRgbaBytes', () => {
  test('converts 0xAARRGGBB pixels to canvas RGBA byte order', () => {
    const pixels = new Uint32Array([0xffff0000, 0xff00ff00, 0x800000ff]);
    const out = new Uint8ClampedArray(pixels.length * 4);
    argbToRgbaBytes(pixels, out);
    expect(Array.from(out)).toEqual([
      0xff, 0x00, 0x00, 0xff,
      0x00, 0xff, 0x00, 0xff,
      0x00, 0x00, 0xff, 0x80,
    ]);
  });
});
