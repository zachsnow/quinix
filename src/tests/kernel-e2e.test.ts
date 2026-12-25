/**
 * End-to-end kernel tests: boot kernel/kernel.qbin in the VM with an
 * in-memory QFS disk, drive the shell via the debug input peripheral, and
 * run user programs that exercise syscalls.
 *
 * Requires `kernel/kernel.qbin` (built by `./build.sh --all`).
 */
import { describe, test, expect } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { Memory } from '@/lib/types';
import { VM } from '@/vm/vm';
import { ClockPeripheral, Peripheral, TimerPeripheral } from '@/vm/peripherals';
import { LowLevelProgram } from '@/lowlevel/lowlevel';
import { AssemblyProgram } from '@/assembly/assembly';
import {
  BlockDevicePeripheral,
  DebugBreakPeripheral,
  DebugFilePeripheral,
  DebugInputPeripheral,
  DebugOutputPeripheral,
  MemoryBlockStorage,
} from '@/platform/server/peripherals';
import {
  DIRENT_DIRECTORY,
  DIRENT_EXECUTABLE,
  DIRENT_USED,
  FAT_END_OF_CHAIN,
  QFS_MAGIC,
  QFS_VERSION,
  SECTOR_SIZE_WORDS,
} from '@/platform/server/qfs';

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const KERNEL_BIN = path.join(ROOT_DIR, 'kernel', 'kernel.qbin');

// === User program compilation ===

function filesIn(dir: string, ext: string): string[] {
  return fs.readdirSync(dir).filter((f) => f.endsWith(ext)).sort().map((f) => path.join(dir, f));
}

const userCache = new Map<string, Uint32Array>();

function compileUser(source: string, asm: string = ''): Uint32Array {
  const key = source + '\0' + asm;
  const cached = userCache.get(key);
  if (cached) {
    return cached;
  }
  const qllFiles = [...filesIn(path.join(ROOT_DIR, 'shared'), '.qll'), ...filesIn(path.join(ROOT_DIR, 'user'), '.qll')];
  const programs = qllFiles.map((f) => LowLevelProgram.parse(fs.readFileSync(f, 'utf-8'), f));
  programs.push(LowLevelProgram.parse(source, 'test.qll'));
  const program = LowLevelProgram.concat(programs);
  const messages = program.typecheck();
  if (messages.errors.length) {
    throw new Error(`compile error:\n${messages}`);
  }
  const qasmFiles = filesIn(path.join(ROOT_DIR, 'user'), '.qasm');
  const entry = qasmFiles.map((f) => AssemblyProgram.parse(fs.readFileSync(f, 'utf-8'), f));
  if (asm) {
    entry.push(AssemblyProgram.parse(asm, 'test.qasm'));
  }
  const combined = AssemblyProgram.concat([...entry, program.compile('test')]);
  const [asmMessages, binary] = combined.assemble();
  if (!binary) {
    throw new Error(`assemble error:\n${asmMessages}`);
  }
  const encoded = binary.encode();
  userCache.set(key, encoded);
  return encoded;
}

// === In-memory QFS image ===

const TOTAL_SECTORS = 512;
const FAT_SECTORS = 4;
const ROOT_SECTOR = 1 + FAT_SECTORS;
const DATA_START = ROOT_SECTOR + 1;

class Disk {
  public readonly storage = new MemoryBlockStorage(TOTAL_SECTORS);
  private sectors = new Map<number, number[]>();
  private nextFree = DATA_START;

  public constructor() {
    this.writeSuperblock();
  }

  private sector(n: number): number[] {
    let s = this.sectors.get(n);
    if (!s) {
      s = new Array(SECTOR_SIZE_WORDS).fill(0);
      this.sectors.set(n, s);
    }
    return s;
  }

  private writeSuperblock(): void {
    const sb = this.sector(0);
    sb.splice(0, 9, QFS_MAGIC, QFS_VERSION, SECTOR_SIZE_WORDS, TOTAL_SECTORS, 1, FAT_SECTORS, ROOT_SECTOR, DATA_START,
      TOTAL_SECTORS - this.nextFree);
    this.setFAT(ROOT_SECTOR, FAT_END_OF_CHAIN);
  }

  private setFAT(sector: number, value: number): void {
    this.sector(1 + Math.floor(sector / SECTOR_SIZE_WORDS))[sector % SECTOR_SIZE_WORDS] = value >>> 0;
  }

  private alloc(): number {
    const s = this.nextFree++;
    this.setFAT(s, FAT_END_OF_CHAIN);
    return s;
  }

  // Adds an entry to a directory; at most 4 entries per directory.
  private addEntry(dir: number, name: string, flags: number, first: number, size: number): void {
    const s = this.sector(dir);
    for (let slot = 0; slot < 4; slot++) {
      const off = slot * 32;
      if (s[off] === 0) {
        s[off] = flags;
        s[off + 1] = first;
        s[off + 2] = size;
        for (let i = 0; i < name.length; i++) {
          s[off + 4 + i] = name.charCodeAt(i);
        }
        return;
      }
    }
    throw new Error('directory full');
  }

  private dirSector(dirPath: string): number {
    let sector = ROOT_SECTOR;
    for (const part of dirPath.split('/').filter((p) => p)) {
      const s = this.sector(sector);
      let found = -1;
      for (let slot = 0; slot < 4; slot++) {
        const off = slot * 32;
        const name = String.fromCharCode(...s.slice(off + 4, off + 28).filter((c) => c));
        if (s[off] & DIRENT_DIRECTORY && name === part) {
          found = s[off + 1];
        }
      }
      if (found === -1) {
        throw new Error(`no directory ${part}`);
      }
      sector = found;
    }
    return sector;
  }

  public mkdir(p: string): this {
    const parent = this.dirSector(path.posix.dirname(p));
    const sector = this.alloc();
    this.addEntry(parent, path.posix.basename(p), DIRENT_USED | DIRENT_DIRECTORY, sector, 0);
    this.writeSuperblock();
    return this;
  }

  public addWords(p: string, words: ArrayLike<number>, size: number, flags: number): this {
    const parent = this.dirSector(path.posix.dirname(p));
    let first = 0;
    let prev = 0;
    for (let i = 0; i < words.length; i += SECTOR_SIZE_WORDS) {
      const s = this.alloc();
      if (prev) {
        this.setFAT(prev, s);
      } else {
        first = s;
      }
      const sector = this.sector(s);
      for (let j = 0; j < SECTOR_SIZE_WORDS && i + j < words.length; j++) {
        sector[j] = words[i + j] >>> 0;
      }
      prev = s;
    }
    this.addEntry(parent, path.posix.basename(p), flags, first, size);
    this.writeSuperblock();
    return this;
  }

  public addText(p: string, text: string): this {
    const bytes = Buffer.from(text, 'utf-8');
    const words: number[] = [];
    for (let i = 0; i < bytes.length; i += 4) {
      words.push((bytes[i] | ((bytes[i + 1] ?? 0) << 8) | ((bytes[i + 2] ?? 0) << 16) | ((bytes[i + 3] ?? 0) << 24)) >>> 0);
    }
    return this.addWords(p, words, bytes.length, DIRENT_USED);
  }

  public addProgram(p: string, source: string, asm: string = ''): this {
    const binary = compileUser(source, asm);
    return this.addWords(p, binary, binary.length * 4, DIRENT_USED | DIRENT_EXECUTABLE);
  }

  public async flush(): Promise<void> {
    for (const [n, data] of this.sectors) {
      await this.storage.write(n, data, SECTOR_SIZE_WORDS);
    }
  }
}

// === Kernel runner ===

class CaptureOutputPeripheral extends DebugOutputPeripheral {
  public async onWrite(data: number[]): Promise<void> {
    this.output += String.fromCodePoint(...data);
  }
}

interface KernelRun {
  output: string;
  result: unknown;
  cycles: number;
}

interface KernelOptions {
  // Replaces the default input, which has every line ready immediately.
  input?: (output: DebugOutputPeripheral) => DebugInputPeripheral;
  // Called with the VM before it runs.
  setup?: (vm: VM, kernel: Memory) => void;
  // Called when a breakpoint added by `setup` is hit.
  onBreak?: (vm: VM) => void;
}

async function runKernel(
  disk: Disk, lines: string[], maxCycles: number = 20_000_000, options: KernelOptions = {}
): Promise<KernelRun> {
  await disk.flush();
  const binary = Memory.fromBytes(new Uint8Array(fs.readFileSync(KERNEL_BIN)));
  const output = new CaptureOutputPeripheral();
  const peripherals: Peripheral[] = [
    new TimerPeripheral(),
    new ClockPeripheral(),
    new DebugBreakPeripheral(),
    output,
    options.input ? options.input(output) : new DebugInputPeripheral([...lines, 'exit']),
    new DebugFilePeripheral(path.dirname(KERNEL_BIN)),
    new BlockDevicePeripheral(disk.storage, SECTOR_SIZE_WORDS),
  ];
  const vm: VM = new VM({
    debug: false,
    peripherals,
    cycles: maxCycles,
    debuggerFactory: () => ({
      start: async () => {
        options.onBreak?.(vm);
        return undefined;
      },
    }),
  });
  options.setup?.(vm, binary);
  const result = await vm.run(binary);
  return { output: output.output, result, cycles: vm.stats.cycles };
}

// Input whose lines arrive only once the given text has been output.
class CuedInputPeripheral extends DebugInputPeripheral {
  public constructor(private readonly output: DebugOutputPeripheral, private readonly cues: [string, string][]) {
    super();
  }

  protected async onRead(): Promise<number[]> {
    const [cue, line] = this.cues.shift()!;
    while (!this.output.output.includes(cue)) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return [...line].map((c) => c.codePointAt(0)!);
  }
}

// === User programs ===

// Shared helpers for test programs: `check` prints PASS/FAIL lines.
const PRELUDE = `
function check(ok: bool, name: string): void {
  if (ok) {
    lib::print("PASS ");
  } else {
    lib::print("FAIL ");
  }
  lib::print(name);
  lib::print("\\n");
}
`;

const HELLO = `
function main(): byte {
  lib::print("hello from user\\n");
  return 0;
}
`;

// K1: syscalls must reject user ranges that aren't entirely mapped.
const BOUNDS = PRELUDE + `
function raw(syscall: byte, h: byte, p: byte, n: byte): byte {
  var fake = std::slice<byte> { pointer = <unsafe * byte>p, length = n, capacity = n };
  return lib::support::syscall2(syscall, h, <unsafe byte>&fake);
}
function main(): byte {
  var buf: byte[8];
  var p = <unsafe byte>&buf[0];
  check(raw(lib::support::WRITE_SYSCALL, 1, p, 0x100000) == -1, "write-huge");
  check(raw(lib::support::WRITE_SYSCALL, 1, 0x50000, 4) == -1, "write-unmapped");
  check(raw(lib::support::READ_SYSCALL, 2, 0x2AFF0, 0x100) == -1, "read-past-stack");
  check(raw(lib::support::READ_SYSCALL, 2, p, 0x7fffffff) == -1, "read-huge");
  check(raw(lib::support::READ_SYSCALL, 2, 0x9000, 4) == -1, "read-guard-page");
  check(lib::support::syscall2(lib::support::WRITE_SYSCALL, 1, 0x50000) == -1, "write-bad-header");
  check(raw(lib::support::WRITE_SYSCALL, 1, p, 0) == 0, "write-empty");
  check(<byte>lib::print("ok\\n") == 3, "write-valid");
  return 0;
}
`;

// K2, K3, K11: heap, file syscalls with paths and modes, truncation.
const FILEIO = PRELUDE + `
function read_all(path: string, buf: byte[]): byte {
  var h = lib::open(path, lib::mode::READ);
  if (<byte>h == -1) {
    return -1;
  }
  var n = <byte>lib::read(h, buf);
  lib::close(h);
  return n;
}
function main(): byte {
  // A large heap allocation must fit in the mapped heap.
  var big = new byte[0x8000];
  big[0x7fff] = 7;
  check(len big == 0x8000 && big[0x7fff] == 7, "heap");
  delete big;

  var h = lib::open("/data/out.txt", lib::mode::WRITE);
  check(<byte>h != -1, "open-write");
  check(<byte>lib::write(h, "hello world") == 11, "write");
  check(<byte>lib::close(h) == 0, "close");
  check(<byte>lib::close(h) == -1, "double-close");

  h = lib::open("/data/out.txt", lib::mode::APPEND);
  check(<byte>lib::write(h, "!!") == 2, "append");
  lib::close(h);

  var storage: byte[2000];
  var buf: byte[] = storage[0:2000];
  var n = read_all("/data/out.txt", buf);
  check(n == 13 && std::str::equal(buf[0:n], "hello world!!"), "read-back");

  h = lib::open("/data/out.txt", lib::mode::READ);
  check(<byte>lib::write(h, "x") == -1, "write-readonly");
  lib::close(h);

  h = lib::open("/data/out.txt", lib::mode::WRITE);
  lib::write(h, "bye");
  lib::close(h);
  n = read_all("/data/out.txt", buf);
  check(n == 3 && std::str::equal(buf[0:n], "bye"), "truncate");

  // Multi-sector file.
  for (var i = 0; i < 1500; i = i + 1) {
    storage[i] = 97 + i % 26;
  }
  h = lib::open("/data/big.txt", lib::mode::WRITE);
  check(<byte>lib::write(h, storage[0:1500]) == 1500, "write-big");
  lib::close(h);
  var other: byte[2000];
  n = read_all("/data/big.txt", other);
  var same = n == 1500;
  for (var j = 0; j < 1500 && same; j = j + 1) {
    same = other[j] == 97 + j % 26;
  }
  check(same, "read-big");

  check(read_all("/data/missing", buf) == -1, "open-missing");
  check(<byte>lib::open("/data", lib::mode::READ) == -1, "open-dir");
  check(<byte>lib::create("/data/new.txt") == 0, "create");
  check(read_all("/data/new.txt", buf) == 0, "created-empty");
  check(<byte>lib::destroy("/data/new.txt") == 0, "destroy");
  check(<byte>lib::destroy("/data/new.txt") == -1, "destroy-missing");
  check(<byte>lib::destroy("/data") == -1, "destroy-nonempty-dir");
  check(<byte>lib::create("/nodir/x") == -1, "create-no-parent");
  return 0;
}
`;

// K7, K10: files beyond the first root directory sector.
const MANYFILES = PRELUDE + `
function exists(path: string): bool {
  var h = lib::open(path, lib::mode::READ);
  if (<byte>h == -1) {
    return false;
  }
  lib::close(h);
  return true;
}
function main(): byte {
  var ok = true;
  ok = ok && <byte>lib::create("/f1") == 0;
  ok = ok && <byte>lib::create("/f2") == 0;
  ok = ok && <byte>lib::create("/f3") == 0;
  ok = ok && <byte>lib::create("/f4") == 0;
  ok = ok && <byte>lib::create("/f5") == 0;
  ok = ok && <byte>lib::create("/f6") == 0;
  check(ok, "create-many");
  check(<byte>lib::destroy("/f6") == 0, "destroy-second-sector");
  check(!exists("/f6"), "destroyed");
  check(exists("/f1") && exists("/f2") && exists("/f5") && exists("/data/f.txt"), "others-intact");
  return 0;
}
`;

// K5: leaks a file handle on every run.
const LEAK = `
function main(): byte {
  var h = lib::open("/data/f.txt", lib::mode::READ);
  if (<byte>h == -1) {
    lib::print("leak: open failed\\n");
    return 1;
  }
  lib::print("leak ok\\n");
  return 0;
}
`;

// K5: handles of other (exited) processes must be rejected.
const FOREIGN = PRELUDE + `
function main(): byte {
  var storage: byte[16];
  var buf: byte[] = storage[0:16];
  var rejected = true;
  for (var h: byte = 0x10; h < 0x18; h = h + 1) {
    rejected = rejected && <byte>lib::read(<lib::handle>h, buf) == -1;
  }
  check(rejected, "foreign-handles");
  return 0;
}
`;

// K6, K14: spawn a child; both yield and make calls while interleaved.
const CHILD = `
function fib(n: byte): byte {
  if (n < 2) {
    return n;
  }
  return fib(n - 1) + fib(n - 2);
}
function main(args: string): byte {
  for (var i = 0; i < 20; i = i + 1) {
    if (fib(10) != 55) {
      lib::print("child: bad fib\\n");
      return 1;
    }
    lib::yield();
  }
  lib::print("child done: ");
  lib::print(args);
  lib::print("\\n");
  return 0;
}
`;

const PARENT = PRELUDE + `
function fib(n: byte): byte {
  if (n < 2) {
    return n;
  }
  return fib(n - 1) + fib(n - 2);
}
function main(): byte {
  var pid = lib::spawn("/bin/child", "xyz");
  check(pid != -1 && pid != 0, "spawn");
  check(lib::spawn("/bin/missing", "") == -1, "spawn-missing");
  var ok = true;
  for (var i = 0; i < 60; i = i + 1) {
    ok = ok && fib(9) == 34;
    lib::yield();
  }
  check(ok, "parent-interleaved");
  return 0;
}
`;

const FAULT = `
function main(): byte {
  lib::print("about to fault\\n");
  var bad = <unsafe * byte>0x9500;
  *bad = 0x42;
  lib::print("unreachable\\n");
  return 0;
}
`;

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function expectAllPass(output: string, names: string[]): void {
  expect(output).not.toContain('FAIL ');
  for (const name of names) {
    expect(output).toContain(`PASS ${name}\n`);
  }
}

function baseDisk(): Disk {
  return new Disk()
    .mkdir('/bin')
    .mkdir('/data')
    .addText('/data/f.txt', 'file contents\n');
}

describe('Kernel: end-to-end', () => {
  test('boots, runs a user program, and exits', async () => {
    const disk = baseDisk().addProgram('/bin/hello', HELLO);
    const run = await runKernel(disk, ['run /bin/hello']);
    expect(run.output).toContain('hello from user');
    expect(run.output).toContain('Goodbye.');
    expect(run.result).toBe(0);
  });

  test('syscalls reject unmapped and out-of-range user buffers', async () => {
    const disk = baseDisk().addProgram('/bin/bounds', BOUNDS).addProgram('/bin/hello', HELLO);
    const run = await runKernel(disk, ['run /bin/bounds', 'run /bin/hello']);
    expectAllPass(run.output, [
      'write-huge', 'write-unmapped', 'read-past-stack', 'read-huge', 'read-guard-page',
      'write-bad-header', 'write-empty', 'write-valid',
    ]);
    expect(run.output).toContain('hello from user');
  });

  test('file syscalls: open modes, read/write, truncate, create/destroy', async () => {
    const disk = baseDisk().addProgram('/bin/fileio', FILEIO);
    const run = await runKernel(disk, ['run /bin/fileio', 'cat /data/out.txt']);
    expectAllPass(run.output, [
      'heap', 'open-write', 'write', 'close', 'double-close', 'append', 'read-back', 'write-readonly',
      'truncate', 'write-big', 'read-big', 'open-missing', 'open-dir', 'create', 'created-empty', 'destroy',
      'destroy-missing', 'destroy-nonempty-dir', 'create-no-parent',
    ]);
    expect(run.output).toContain('bye\n');
  });

  test('directories spanning multiple sectors', async () => {
    const disk = baseDisk().addProgram('/bin/many', MANYFILES);
    const run = await runKernel(disk, ['run /bin/many', 'ls /']);
    expectAllPass(run.output, ['create-many', 'destroy-second-sector', 'destroyed', 'others-intact']);
    expect(run.output).toContain('- f5');
    expect(run.output).not.toContain('- f6');
  });

  test('repeated runs do not leak memory or file handles', async () => {
    const disk = baseDisk().addProgram('/bin/leak', LEAK).addProgram('/bin/foreign', FOREIGN);
    const runs = 30;
    const lines = Array.from({ length: runs }, () => 'run /bin/leak');
    const run = await runKernel(disk, [...lines, 'run /bin/foreign'], 100_000_000);
    expect(count(run.output, 'leak ok')).toBe(runs);
    expectAllPass(run.output, ['foreign-handles']);
  });

  test('a faulting process is killed and the kernel continues', async () => {
    const disk = baseDisk().addProgram('/bin/fault', FAULT).addProgram('/bin/hello', HELLO);
    const run = await runKernel(disk, ['run /bin/fault', 'run /bin/fault', 'run /bin/hello']);
    expect(count(run.output, 'process: fault at')).toBe(2);
    expect(run.output).not.toContain('unreachable');
    expect(run.output).toContain('hello from user');
  });

  test('spawn runs a child concurrently with its parent', async () => {
    const disk = baseDisk().addProgram('/bin/parent', PARENT).addProgram('/bin/child', CHILD);
    const run = await runKernel(disk, ['run /bin/parent']);
    expectAllPass(run.output, ['spawn', 'spawn-missing', 'parent-interleaved']);
    expect(run.output).toContain('child done: xyz');
  });

  test('syscalls work even if the user program clobbers r62', async () => {
    // Writes a slice via the WRITE syscall with r62 (QLL's "one") set to garbage.
    const asm = `
@global::clobber_write:
  mov r10 r0
  load r2 r63
  mov r11 r62
  constant r62 0x7
  constant r0 0x2
  constant r1 0x1
  constant r4 0x80
  int r4
  mov r62 r11
  jmp r10
`;
    const source = `
function clobber_write(s: * string): void;
function main(): byte {
  var s: string = "clobbered ok\\n";
  clobber_write(&s);
  lib::print("after\\n");
  return 0;
}
`;
    const disk = baseDisk().addProgram('/bin/clobber', source, asm);
    const run = await runKernel(disk, ['run /bin/clobber']);
    expect(run.output).toContain('clobbered ok');
    expect(run.output).toContain('after');
    expect(run.output).toContain('Goodbye.');
  });

  test('verbose on/off/toggle', async () => {
    const run = await runKernel(baseDisk(), ['verbose on', 'verbose', 'verbose off', 'verbose']);
    const out = run.output;
    // `on` enables, the bare toggle then disables, `off` disables, and the toggle enables.
    expect(count(out, 'Verbose mode on.')).toBe(2);
    expect(count(out, 'Verbose mode off.')).toBe(2);
    expect(out.indexOf('Verbose mode on.')).toBeLessThan(out.indexOf('Verbose mode off.'));
    expect(run.result).toBe(0);
  });

  test('shell resolves paths relative to the working directory', async () => {
    const disk = baseDisk().addProgram('/bin/hello', HELLO);
    const longPath = '/' + 'a'.repeat(80);
    const run = await runKernel(disk, [
      'cd /bin',
      'pwd',
      'run hello',
      'cd ../data',
      'pwd',
      'cat f.txt',
      'ls .',
      'cd ..',
      'pwd',
      'cat ./data/../data/f.txt',
      'cd nope',
      'cd /data/f.txt',
      `run ${longPath}`,
      'run /data/f.txt',
      'mkdir /data/sub',
      'touch /data/sub/x',
      'rm /data/sub',
      'rm /data/sub/x',
      'rm /data/sub',
      'ls /data',
    ]);
    const out = run.output;
    expect(out).toContain('$ /bin\n');
    expect(out).toContain('hello from user');
    expect(out).toContain('$ /data\n');
    expect(count(out, 'file contents')).toBe(2);
    expect(out).toContain('- f.txt');
    expect(out).toContain('$ /\n');
    expect(out).toContain('cd: not found: nope');
    expect(out).toContain('cd: not a directory: /data/f.txt');
    expect(out).toContain('run: path too long');
    // Not marked executable.
    expect(out).toContain('run: failed to load program');
    expect(count(out, 'rm: failed to delete')).toBe(1);
    expect(out).not.toContain('sub');
    expect(run.result).toBe(0);
  });

  test('failed runtime checks kill only the process', async () => {
    const program = (body: string) => `
function main(args: string): byte {
  var a: byte[4];
  var i = 7 + len args;
  var p: * byte = null;
  ${body}
  lib::print("unreachable\\n");
  return 0;
}
`;
    const disk = baseDisk()
      .mkdir('/t')
      .addProgram('/t/bounds', program('a[i] = 1;'))
      .addProgram('/t/null', program('*p = 1;'))
      .addProgram('/t/halt', `function stop(): void; ${program('stop();')}`, '@global::stop:\n  constant r0 0x1\n  halt\n')
      .addProgram('/bin/hello', HELLO);
    const run = await runKernel(disk, ['run /t/bounds', 'run /t/null', 'run /t/halt', 'run /bin/hello']);
    expect(run.output).toMatch(/process: fault at 0x[0-9a-f]+: index out of bounds/);
    expect(run.output).toMatch(/process: fault at 0x[0-9a-f]+: null pointer/);
    expect(run.output).toMatch(/process: fault at 0x[0-9a-f]+: privileged instruction/);
    expect(run.output).not.toContain('unreachable');
    expect(run.output).toContain('hello from user');
    expect(run.result).toBe(0);
  });

  test('a process may exit at any point while the shell waits for it', async () => {
    // Interrupt the kernel `steps` instructions after it first enables
    // interrupts, so that the process runs to completion at that point.
    const ENABLE = [0x05010000, 0x0, 0x05020000, 0x1, 0x03010200];
    const disk = baseDisk().addProgram('/bin/nop', 'function main(): byte { return 0; }');
    for (let steps = 0; steps <= 60; steps++) {
      let address = 0;
      const run = await runKernel(disk, ['run /bin/nop', 'pwd'], undefined, {
        setup: (vm, kernel) => {
          const offset = kernel.findIndex((_, i) => ENABLE.every((word, j) => kernel[i + j] === word));
          expect(offset).toBeGreaterThanOrEqual(0);
          address = VM.PROGRAM_ADDR + offset + ENABLE.length;
          vm.addBreakpoint({ address, type: 'execute' });
        },
        onBreak: (vm) => {
          vm.removeBreakpoint(address);
          if (steps > 0) {
            vm.step(steps);
          }
          vm.interrupt(0x2);
        },
      });
      expect([steps, run.result]).toEqual([steps, 0]);
    }
  });

  test('other processes run while one waits for input', async () => {
    const disk = baseDisk()
      .addProgram('/bin/ticker', `
function main(): byte {
  for (var i = 0; i < 5; i = i + 1) {
    lib::print("tick ");
    lib::yield();
  }
  lib::print("ticked\\n");
  while (true) {}
  return 0;
}
`)
      .addProgram('/bin/reader', `
function main(): byte {
  lib::spawn("/bin/ticker", "");
  var buffer: byte[4];
  var n = <byte>lib::input(buffer);
  lib::print("read ");
  lib::print(buffer[0:n]);
  lib::print("\\n");
  return 0;
}
`);
    const run = await runKernel(disk, [], undefined, {
      input: (output) => new CuedInputPeripheral(output, [
        ['$ ', 'run /bin/reader'],
        ['ticked', 'typed'],
        ['read ', 'exit'],
      ]),
    });
    // Input longer than the buffer is truncated.
    expect(run.output).toContain('read type\n');
    expect(run.result).toBe(0);
  });

  test('several processes can wait for input, and a killed one does not lose it', async () => {
    const reader = `
function read(name: string): void {
  var buffer: byte[16];
  lib::print(name);
  var n = <byte>lib::input(buffer);
  lib::print(name);
  lib::print(buffer[0:n]);
  lib::print("\\n");
}
`;
    const disk = baseDisk()
      .addProgram('/bin/child', reader + 'function main(): byte { read("child:"); return 0; }')
      .addProgram('/bin/both', reader + `
function main(): byte {
  lib::spawn("/bin/child", "");
  read("parent:");
  var t = clock::now();
  while (clock::now() - t < 100) {}
  return 0;
}
`)
      .addProgram('/bin/orphan', `
function main(): byte {
  lib::spawn("/bin/child", "");
  var t = clock::now();
  while (clock::now() - t < 100) {}
  lib::print("leaving\\n");
  return 0;
}
`);
    const both = await runKernel(disk, ['run /bin/both', 'one', 'two']);
    expect(both.output).toContain('parent:one\n');
    expect(both.output).toContain('child:two\n');
    expect(both.result).toBe(0);

    // The shell gets the line that the killed child was waiting for.
    const orphan = await runKernel(disk, [], undefined, {
      input: (output) => new CuedInputPeripheral(output, [
        ['$ ', 'run /bin/orphan'],
        ['leaving\n\n$ ', 'pwd'],
        ['$ /\n', 'exit'],
      ]),
    });
    expect(orphan.output).toContain('$ /\n');
    expect(orphan.result).toBe(0);
  });

  test('an open file cannot be opened for writing, nor reopened while written', async () => {
    const disk = baseDisk().addProgram('/bin/twice', PRELUDE + `
function open(m: lib::mode): byte {
  return <byte>lib::open("/data/w.txt", m);
}
function main(): byte {
  var w = open(lib::mode::WRITE);
  check(w != -1, "writer");
  check(open(lib::mode::WRITE) == -1, "second-writer");
  check(open(lib::mode::APPEND) == -1, "second-appender");
  check(open(lib::mode::READ) == -1, "reader-during-write");
  lib::write(<lib::handle>w, "data");
  lib::close(<lib::handle>w);

  var r1 = open(lib::mode::READ);
  var r2 = open(lib::mode::READ);
  check(r1 != -1 && r2 != -1, "two-readers");
  check(open(lib::mode::APPEND) == -1, "append-during-read");
  lib::close(<lib::handle>r1);
  lib::close(<lib::handle>r2);
  w = open(lib::mode::APPEND);
  check(w != -1, "append-after-close");

  check(<byte>lib::create("/..") == -1, "create-dotdot");
  check(<byte>lib::create("/data/.") == -1, "create-dot");
  check(<byte>lib::open("..", lib::mode::WRITE) == -1, "open-dotdot");

  var bad = std::slice<byte> { pointer = <unsafe * byte>0x50000, length = 1, capacity = 1 };
  check(!std::console::print(<unsafe byte[]>bad), "print-error");
  check(std::console::print("ok\\n"), "print-ok");
  return 0;
}
`);
    const run = await runKernel(disk, ['run /bin/twice', 'cat /data/w.txt']);
    expectAllPass(run.output, [
      'writer', 'second-writer', 'second-appender', 'reader-during-write', 'two-readers', 'append-during-read',
      'append-after-close', 'create-dotdot', 'create-dot', 'open-dotdot', 'print-error', 'print-ok',
    ]);
    expect(run.output).toContain('$ data\n');
  });

  test('shell ignores extra spaces', async () => {
    const disk = baseDisk().addProgram('/bin/args', 'function main(args: string): byte { lib::print("["); lib::print(args); lib::print("]"); return 0; }');
    const run = await runKernel(disk, ['  cat   /data/f.txt  ', '   ', ' pwd', 'run  /bin/args  a  b ', 'run /bin/args ']);
    expect(run.output).toContain('$ file contents');
    expect(run.output).toContain('$ $ /\n');
    expect(run.output).toContain('[a  b]');
    expect(run.output).toContain('[]');
  });
});
