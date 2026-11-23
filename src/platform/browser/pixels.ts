/**
 * Converts 0xAARRGGBB framebuffer pixels into canvas ImageData byte order (R, G, B, A).
 */
export function argbToRgbaBytes(pixels: Uint32Array, out: Uint8ClampedArray): void {
  for (let i = 0; i < pixels.length; i++) {
    const pixel = pixels[i];
    out[i * 4 + 0] = (pixel >>> 16) & 0xff; // R
    out[i * 4 + 1] = (pixel >>> 8) & 0xff;  // G
    out[i * 4 + 2] = pixel & 0xff;          // B
    out[i * 4 + 3] = (pixel >>> 24) & 0xff; // A
  }
}
