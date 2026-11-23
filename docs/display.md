# Display & Keyboard Peripherals

Framebuffer-based color display and keyboard input peripherals for Quinix.

## Display Peripheral

### Overview

The display peripheral provides a DMA-style color display. Programs allocate a framebuffer in memory
and point the peripheral to it. On FLIP, the peripheral reads pixels from that address and updates the
display. This is how classic VGA and DMA-based graphics hardware worked.

The display supports user-specified resolutions: the kernel writes the requested width and height
to shared memory before each FLIP, similar to DOS video modes.

### Memory Layout

Memory is word-addressed: each offset is in words (one 32-bit word each), not bytes.

```
Offset  Description
+0      Control register (IO - triggers notify)
+1      Width in pixels (writable)
+2      Height in pixels (writable)
+3      Framebuffer pointer (physical address, writable)
```

Total peripheral memory: 4 words (1 IO + 3 shared).

The framebuffer itself lives elsewhere in physical memory, allocated by the program (baremetal) or kernel (usermode).

### Control Register

| Value | Name    | Description |
|-------|---------|-------------|
| 0x00  | READY   | Idle state |
| 0x01  | FLIP    | Read framebuffer and update display |
| 0x02  | PENDING | Flip in progress |
| 0xFF  | ERROR   | Error occurred |

FLIP sets the control register to ERROR if `width * height` is 0 or the framebuffer
(`pointer` through `pointer + width * height`) extends past the end of physical memory.
A FLIP with a null framebuffer pointer does nothing and returns to READY.

### Pixel Format

Each pixel is one 32-bit word in `0xAARRGGBB` order:

```
Bits 0-7:   Blue
Bits 8-15:  Green
Bits 16-23: Red
Bits 24-31: Alpha (255 = opaque)
```

Example values:
- `0xFFFF0000` = opaque red
- `0xFF00FF00` = opaque green
- `0xFF0000FF` = opaque blue
- `0x00000000` = transparent black

### Renderers

Two rendering backends are available:

- **SDL2 via Bun FFI** (`src/platform/server/sdl-renderer.ts`) — Native window using SDL2. Supports dynamic resolution changes. Enable with `--display WxH`.
- **HTML Canvas** (`src/platform/browser/`) — Browser-based rendering for the web interface.

## Keyboard Peripheral

### Overview

The keyboard peripheral provides real-time key state as five bitmask words. Programs poll the bitmasks to check which keys are currently held down; the peripheral raises no interrupt.

### Memory Layout

All five words are shared (no IO words), and read-only from the program's perspective.

```
Offset  Description
+0      Special/modifier key bitmask (see below)
+1      ASCII 0-31 key state (bit N = ASCII code N)
+2      ASCII 32-63 key state (bit N = ASCII code 32+N)
+3      ASCII 64-95 key state (bit N = ASCII code 64+N)
+4      ASCII 96-127 key state (bit N = ASCII code 96+N)
```

### Special Key Bitmask

| Bit  | Value | Key |
|------|-------|-----|
| 0    | 0x01  | Left arrow |
| 1    | 0x02  | Right arrow |
| 2    | 0x04  | Up arrow |
| 3    | 0x08  | Down arrow |
| 4    | 0x10  | Space |
| 5    | 0x20  | Escape |
| 6    | 0x40  | Enter |
| 7    | 0x80  | Tab |
| 8    | 0x100 | Backspace |
| 9    | 0x200 | Delete |
| 10   | 0x400 | Shift |
| 11   | 0x800 | Ctrl |
| 12   | 0x1000 | Alt |
| 13   | 0x2000 | Meta |

The `W`, `A`, `S`, and `D` keys also set the up, left, down, and right arrow bits (in addition to their ASCII bits).

The SDL renderer updates these bitmasks on key-down/key-up events.

## Peripheral Identifiers

| Peripheral | Identifier |
|------------|------------|
| Display    | 0x5        |
| Keyboard   | 0x10       |

## Usage

### Baremetal

Baremetal programs access peripherals directly via physical addresses:

```c
// Initialize display at known peripheral base address
var fb = display::init(DISPLAY_BASE, SCREEN_W, SCREEN_H);
graphics::clear(&fb, graphics::color::BLACK);
graphics::fill_rect(&fb, 10, 10, 50, 50, graphics::color::RED);
display::flip(DISPLAY_BASE);

// Read keyboard state
var keys = keyboard::read(KEYBOARD_BASE);
if (keys & keyboard::KEY_LEFT) { /* ... */ }
```

Run with: `bun run bin/qvm.ts program.qbin --display 320x200 --keyboard`

### Usermode (Kernel)

Usermode programs use syscalls. The kernel maps the framebuffer into the process's virtual address space:

```c
// Request a 320x200 display
var fb = display::open(320, 200);
graphics::clear(&fb, graphics::color::BLACK);
graphics::fill_rect(&fb, 10, 10, 50, 50, graphics::color::RED);
display::flip();
display::close();

// Read keyboard state
var keys = keyboard::read();
if (keys & keyboard::KEY_LEFT) { /* ... */ }
```

Run with: `bun run bin/qvm.ts kernel/kernel.qbin --disk image/disk.qfs --display 320x200 --keyboard`

### Display Syscalls

| Syscall | Number | Args | Description |
|---------|--------|------|-------------|
| DISPLAY_OPEN  | 0x9 | result_ptr, width, height | Open display at requested resolution |
| DISPLAY_FLIP  | 0xA | (none) | Present framebuffer to screen |
| DISPLAY_CLOSE | 0xB | (none) | Release display ownership |
| KEY_STATE     | 0xC | (none) | Returns the special key bitmask in r0 |
| KEY_ASCII     | 0xD | ascii | Returns 1 if the ASCII key (0-127) is held, otherwise 0 |

`DISPLAY_OPEN` allocates a framebuffer in physical memory, maps it into the calling process's virtual address space at `0x40000`, and writes `{fb_addr, width, height}` to the result struct. Width and height must be nonzero and at most 1920x1080, and the 3-word result struct must lie in a single writable page. It returns 0 on success and -1 on failure. Only one process can own the display at a time; the display is released (and the framebuffer freed) when its owner calls DISPLAY_CLOSE or exits.

## Graphics Library

The `shared/graphics.qll` library provides drawing primitives that work with the framebuffer:

- `graphics::clear(fb, color)` — Clear entire framebuffer
- `graphics::fill_rect(fb, x, y, w, h, color)` — Filled rectangle
- `graphics::fill_circle(fb, cx, cy, r, color)` — Filled circle
- `graphics::font::draw_char(fb, x, y, ch, fg, bg)` — Draw character (5x7 bitmap font)
- `graphics::font::draw_string(fb, x, y, str, fg, bg)` — Draw string

Predefined colors in `graphics::color::`: `BLACK`, `WHITE`, `RED`, `GREEN`, `BLUE`, `YELLOW`, `CYAN`, `MAGENTA`, `GRAY`.
