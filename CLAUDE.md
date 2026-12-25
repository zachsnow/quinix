# Quinix

Quinix is an educational project implementing a complete virtual computing stack: a 32-bit RISC virtual machine, an assembly language, a C-like high-level language, and a simple operating system for the VM written in the high-level
language.

## Architecture

```
QLL Source (.qll)
    ↓ qllc
QASM Assembly (.qasm)
    ↓ qasm
Binary (.qbin)
    ↓ qvm
Execution
```

## Build & Test

```bash
bun install       # Install dependencies
./build.sh --all  # Generate parsers, type check, build kernel, etc.
bun test          # Run test suite
```

Generated parsers are not committed, so tests fail in a fresh clone until `./build.sh` has run. If `src/lowlevel/parser.ts` is missing, run `scripts/setup.sh` before anything else; it installs dependencies and builds everything. Cloud sessions have no display: use `--display-file` instead of an SDL window.

## Conventions

- Always build and run the tests after making a change.
- Only add tests for critical code; do not aim for 100% coverage.
- Use braces even for simple `if` branches.
- Commit with a one-line message and no attribution trailers, once the build succeeds.

## CLI Tools

All tools are in `bin/` and run via bun:

```bash
bun run qllc <file.qll>     # Compile QLL to QASM
bun run qasm <file.qasm>    # Assemble QASM to binary
bun run qvm <file.qbin>     # Execute binary
bun run qrun <file.qll>     # Compile, assemble, and run
bun run qos                 # Run the kernel with the example disk image
```

## Project Structure

- `src/vm/` - Virtual machine (QPU with 64 registers, MMU, peripherals)
- `src/assembly/` - QASM parser and assembler
- `src/lowlevel/` - QLL compiler (parser, typechecker, codegen)
- `src/lib/` - Shared utilities
- `shared/` - QLL standard library (std.qll, alloc.qll, etc.)
- `bare/` - Baremetal target support (entrypoint, allocator binding)
- `user/` - Usermode target support (syscalls, entrypoint, allocator binding)
- `kernel/` - OS kernel (in QLL)
- `examples/` - Example programs in QASM and QLL
- `docs/` - Architecture documentation
- `tests/` - Test QASM and QLL programs that are executed by the test runner

## Languages

### QASM (Assembly)

```asm
; Comments use semicolons
data @hello 'Hello world!\n'
constant r0 @hello
load r1 r1
@loop:
  load r3 r0
  store r1 r3
  add r0 r0 r2
jnz r3 @loop
halt
```

Instructions include: `halt`, `int`, `load`, `store`, `mov`, `constant`, `add`, `sub`, `mul`, `div`, `mod`, `and`, `or`, `not`, `shl`, `shr`, `eq`, `neq`, `lt`, `gt`, `jmp`, `jz`, `jnz`, `nop`, `wait`, `rjmp`, `rjz`, `rjnz`, signed ops (`slt`, `sgt`, `sdiv`, `smod`, `sar`), and float ops (`fadd`, `fsub`, `fmul`, `fdiv`, `feq`, `flt`, `fgt`, `itof`, `utof`, `ftoi`).

Registers: `r0`-`r63`, `ip`

### QLL (High-level)

```c
// C-like syntax
function main(): byte {
  var buffer: byte[0x100];
  std::console::print("Say something! ");
  if (!std::console::input(buffer)) {
    return -1;
  }
  std::console::print(buffer);
  return 0;
}
```

Types: `byte`, `int`, `float`, `bool`, pointers (`*T`), arrays (`T[]`, `T[n]`), structs, function types, generics (`<T>`)

Keywords: `function`, `var`, `global`, `struct`, `type`, `namespace`, `using`, `if`, `else`, `while`, `for`, `return`, `break`, `unsafe`, `new`, `delete`, `len`, `cap`, `sizeof`

## Parser Generation

Parsers are generated from PEG grammars using [peggy](https://peggyjs.org/) with the ts-pegjs plugin:

- `src/assembly/parser.pegjs` → QASM parser
- `src/lowlevel/*.pegjs` → QLL parser (layered: base → types → expressions → statements)

Regenerate with `./build.sh`.

## Related Projects

- `../quinix-site` - Project website with documentation series
- `../quinix-vscode` - VS Code extension for QASM/QLL syntax highlighting
