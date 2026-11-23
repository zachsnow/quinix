/**
 * CLI smoke tests.
 * Verifies the CLI tools (qllc, qasm, qvm) work end-to-end.
 */

import fs from 'fs';
import path from 'path';
import { $ } from 'bun';

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const TMP_DIR = path.join(ROOT_DIR, '.test-tmp');

beforeAll(() => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
});

afterAll(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

function tmpFile(name: string): string {
  return path.join(TMP_DIR, name);
}

describe('qllc', () => {
  test('compiles a simple QLL file to QASM', async () => {
    const input = tmpFile('simple.qll');
    const output = tmpFile('simple.qasm');
    fs.writeFileSync(input, 'function main(): byte { return 42; }');

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qllc.ts')} -o ${output} ${input}`.quiet().nothrow();
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(output)).toBe(true);

    const qasm = fs.readFileSync(output, 'utf-8');
    expect(qasm).toContain('halt');
  });

  test('reports type errors', async () => {
    const input = tmpFile('error.qll');
    fs.writeFileSync(input, 'function main(): byte { return "not a byte"; }');

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qllc.ts')} -o ${tmpFile('error.qasm')} --target=none ${input}`.quiet().nothrow();
    expect(result.exitCode).not.toBe(0);
  });
});

describe('qasm', () => {
  test('assembles a simple QASM file to binary', async () => {
    const input = tmpFile('simple.qasm');
    const output = tmpFile('simple.qbin');
    fs.writeFileSync(input, 'constant r0 0x0000002a\nhalt\n');

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qasm.ts')} -o ${output} --target=none ${input}`.quiet().nothrow();
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(output)).toBe(true);

    const stat = fs.statSync(output);
    expect(stat.size).toBeGreaterThan(0);
  });
});

describe('qvm', () => {
  test('runs a binary and exits with program return value', async () => {
    const qasmInput = tmpFile('exit0.qasm');
    const qbinOutput = tmpFile('exit0.qbin');
    fs.writeFileSync(qasmInput, 'halt\n');

    await $`bun run ${path.join(ROOT_DIR, 'bin/qasm.ts')} -o ${qbinOutput} --target=none ${qasmInput}`.quiet().nothrow();

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qvm.ts')} ${qbinOutput}`.quiet().nothrow();
    expect(result.exitCode).toBe(0);
  });

  test('accepts a hex --size', async () => {
    const qasmInput = tmpFile('size.qasm');
    const qbinOutput = tmpFile('size.qbin');
    fs.writeFileSync(qasmInput, 'constant r0 0x7\nhalt\n');
    await $`bun run ${path.join(ROOT_DIR, 'bin/qasm.ts')} -o ${qbinOutput} --target=none ${qasmInput}`.quiet().nothrow();

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qvm.ts')} --size 0x10000 ${qbinOutput}`.quiet().nothrow();
    expect(result.exitCode).toBe(7);
  });

  test('reports VM errors on stderr without --verbose', async () => {
    const qasmInput = tmpFile('fault.qasm');
    const qbinOutput = tmpFile('fault.qbin');
    // Load from far beyond the end of memory.
    fs.writeFileSync(qasmInput, 'constant r0 0xfffffff0\nload r0 r0\nhalt\n');
    await $`bun run ${path.join(ROOT_DIR, 'bin/qasm.ts')} -o ${qbinOutput} --target=none ${qasmInput}`.quiet().nothrow();

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qvm.ts')} ${qbinOutput}`.quiet().nothrow();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain('error:');
  });
});

describe('qrun', () => {
  test('runs in-process without writing intermediates to the cwd', async () => {
    const dir = tmpFile('qrun');
    fs.mkdirSync(dir, { recursive: true });
    const input = path.join(dir, 'prog.qll');
    fs.writeFileSync(input, 'function main(): byte { return 3; }');

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qrun.ts')} ${input}`.cwd(dir).quiet().nothrow();
    expect(result.exitCode).toBe(3);
    expect(fs.readdirSync(dir)).toEqual(['prog.qll']);
  }, 15000);
});

describe('qfs', () => {
  test('create --from exits non-zero when entries cannot be added', async () => {
    const dir = tmpFile('qfs-src');
    fs.mkdirSync(path.join(dir, 'a'.repeat(40)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a'.repeat(40), 'f.txt'), 'hi');
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok');

    const result = await $`bun run ${path.join(ROOT_DIR, 'bin/qfs.ts')} create ${tmpFile('t.qfs')} --from ${dir}`.quiet().nothrow();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('parent directory not found');
  });
});

describe('qllc + qasm + qvm pipeline', () => {
  test('compiles, assembles, and runs a QLL program', async () => {
    const qllInput = tmpFile('pipeline.qll');
    const qasmOutput = tmpFile('pipeline.qasm');
    const qbinOutput = tmpFile('pipeline.qbin');

    fs.writeFileSync(qllInput, 'function main(): byte { return 0; }');

    // Compile (--target=none to avoid slow auto-includes)
    const compileResult = await $`bun run ${path.join(ROOT_DIR, 'bin/qllc.ts')} --target=none -o ${qasmOutput} ${qllInput}`.quiet().nothrow();
    expect(compileResult.exitCode).toBe(0);

    // Assemble
    const asmResult = await $`bun run ${path.join(ROOT_DIR, 'bin/qasm.ts')} --target=none -o ${qbinOutput} ${qasmOutput}`.quiet().nothrow();
    expect(asmResult.exitCode).toBe(0);

    // Run
    const runResult = await $`bun run ${path.join(ROOT_DIR, 'bin/qvm.ts')} ${qbinOutput}`.quiet().nothrow();
    expect(runResult.exitCode).toBe(0);
  }, 15000);
});
