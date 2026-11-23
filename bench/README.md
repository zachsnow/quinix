# Benchmarks

Performance smoke tests for the Quinix VM. Cycle counts are checked by `bun test`; timing is checked by `bun run bench`.

## Files

| File | Purpose |
|------|---------|
| `compute.qll` | Arithmetic-intensive benchmark (nested loops with multiply/add) |
| `memory.qll` | Memory-intensive benchmark (array fill + sum with load/store) |
| `bench.ts` | Benchmark runner, CLI (`bench` and `bench --update`), exports for tests |
| `bench.test.ts` | Exact cycle-count checks that run during `bun test` |
| `baseline.ts` | Native ceiling measurement (how fast can JS iterate + yield?) |
| `bench.json` | Committed baseline with expected cycle counts and best timings |

## Usage

Run benchmarks and diff against committed baseline:

```bash
bun run bench
```

Update the baseline after intentional VM or codegen changes:

```bash
bun run bench:update
```

Compare VM performance against the native JS ceiling:

```bash
bun run bench:baseline
```

## How it works

QLL benchmark cycle counts are **deterministic** for a given binary — if the compiler or VM changes instruction counts, the test fails. Run `bench:update` to accept the new counts.

Wall-clock timing is checked only by `bun run bench`, against the baseline best (best-of-5 runs); it reports a REGRESSION and exits non-zero if timing regresses by more than 20%. Timing is not checked in `bun test`, where it would be flaky.

The kernel benchmark boots the OS with a disk image and cycle limit. With cycle-based timer and clock peripherals it is deterministic too, so its cycle count is asserted exactly.
