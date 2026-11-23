/**
 * Benchmark smoke tests. Runs during `bun test` to catch codegen and VM
 * regressions.
 *
 * Cycle counts are deterministic, so each benchmark runs once and asserts
 * an exact cycle count match against the baseline. Wall-clock timing is too
 * noisy for the test suite; `bun run bench` checks it instead.
 */
import { describe, test, expect } from 'bun:test';

import {
  KERNEL_MAX_CYCLES,
  QLL_BENCHMARKS,
  compileBench,
  runBenchmark,
  runKernelBenchmark,
  loadBaseline,
} from './bench';

describe('benchmarks', () => {
  const baseline = loadBaseline();

  if (!baseline) {
    console.log('[bench] No bench.json found. Run `bun run bench:update` to create one.');
  }

  for (const name of QLL_BENCHMARKS) {
    test(name, async () => {
      const binary = compileBench(name);
      const result = await runBenchmark(binary);
      if (baseline?.benchmarks[name]) {
        expect(result.cycles).toBe(baseline.benchmarks[name].cycles);
      }
    });
  }

  test('kernel-boot', async () => {
    const result = await runKernelBenchmark(KERNEL_MAX_CYCLES);
    if (baseline?.benchmarks['kernel-boot']) {
      expect(result.cycles).toBe(baseline.benchmarks['kernel-boot'].cycles);
    }
  });
});
