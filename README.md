# Quinix: A quarantine experiment

[Quinix](https://quinix.vein.io) is an enjoyable excursion into virtual machines, assemblers,
compilers, and operating systems.

## Getting started

To try out the operating system, you can run the example disk image:

```bash
bun install
./build.sh --all
bun run qvm kernel/kernel.qbin --disk image/disk.qfs
```

### QPU

First thing's first: [let's design a CPU!](./docs/qpu.md)

The QPU is an idealized 32-bit RISC processor. It supports a more-or-less
arbitrary number of *peripherals*, which interact with it via direct memory
access.  It supports hardware and software *interrupts*, including a timer
and a generic software interrupt. It has a simple memory-mapping
unit (or MMU), to assist in the implementation of virtual memory.

### QVM

Now that we have in mind a simple architecture, [let's build a virtual machine!](./docs/qvm.md)

The Quinix virtual machine, or QVM, implements the QPU. It is implemented
in TypeScript and runs on bun (and probably other runtimes). It models the memory of the system as a
`Uint32Array`. It supports just a few peripherals for now, including console input and output.
It even supports 32-bit color via a "display" peripheral, backed by SDL2.

### QASM

Writing binaries for the QVM is pain, so [let's build an assembler!](./docs/qasm.md)

The Quinix assembler, or QASM, is a Typescript assembler that can assemble binaries to run
on the QVM.  It supports a fairly minimal assembly language -- it is not a "macro assembler",
but it does provide a few useful facilities, like labels for code locations and data,
that make it somewhat easier to write binaries for our virtual machine.

### QLL

Even writing assembly and assembling it with QASM can be tedious, but (for now) instead
of improving the QASM experience (for instance, by adding pseudo-instructions that are compiled
to "native" instructions)... [Let's build a compiler!](./docs/qll.md)

The Quinix "low-level language", or QLL, is something like a simplified C. To be honest,
QLL is still pretty frustratingly low level, so we'll extend QLL as we go. But it gets
the job done. It also supports linking compiled QLL programs with QASM assembly, so that
very low-level bits can be written directly in assembly.

### Quinix OS

Finally, we have the tools we need... [Let's build an operating system!](./docs/qos.md)

The Quinix OS (QOS) is a _very_ simply preemptively multi-tasking, monolithic operating system.
It provides a number of syscalls to user binaries, allowing them to access "hardware" peripherals
like block devices, console output, and even a simple color display. It supports virtual
memory via an MMU peripheral, giving each process its own "view" of a 32-bit address space.

> So far QOS doesn't have complete graphics support; implementing a simple window manager
> is next on the list! You can play brickout though!

## Local development

The only prerequisite is [bun](https://bun.sh) (plus SDL2 if you want to use the display).
Install dependencies and build the parsers, libraries, kernel, and example disk image:

```bash
bun install
./build.sh --all
```

The build also bundles each of the command-line tools (`qasm`, `qllc`, `qrun`, `qvm`, `qdasm`,
`qfs`, `qstrings`, and `qbench`) into a standalone executable in `build/`. The bundled tools
find the project root (for `shared/`, `bare/`, and `user/`) by walking up from `build/`; set
`QUINIX_ROOT` to override this.

To watch for changes and rebuild automatically:

```bash
./watch.sh
```

To compile, assemble, and run a QLL program on "bare metal" -- that is, without the support
of the operating system:

```bash
bun run qllc -o file.qasm file.qll
bun run qasm -o file.qbin file.qasm
bun run qvm file.qbin
```

Or use the combined runner, which compiles, assembles, and runs in one step without writing
any intermediate files (pass `--keep` to write `file.qasm` and `file.qbin` to the current
directory):

```bash
bun run qrun file.qll
```

To run the kernel with the example disk image:

```bash
bun run qos
```

It implements a minimal shell; try `run bin/hello-world.qbin` or `run bin/brickout.qbin`.

Run tests:

```bash
bun test
```

## Browser

The bulk of the Quinix infrastructure (the assembler, compiler, and virtual machine, along with a few peripherals)
can be run in the browser via the `quinix.js` library. After building it can be found at `build/quinix.js`.

## Installing

I wouldn't do that if I were you.
