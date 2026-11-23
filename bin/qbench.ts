#! /usr/bin/env bun
/**
 * Performance benchmark harness for Quinix VM.
 * Compiles and runs a QLL program, reporting timing and instruction counts.
 */
import path from "path";

import { Memory } from "@/lib/types";
// Load the VM before the server peripherals (which extend VM peripherals).
import { VM } from "@/vm/vm";
import { ClockPeripheral, Peripheral, TimerPeripheral } from "@/vm/peripherals";
import { parseArguments } from "@server/cli";
import {
  DebugBreakPeripheral,
  DebugOutputPeripheral,
} from "@server/peripherals";
import { BuildError, buildQLLFiles } from "./lib/toolchain";

interface Options {
  file: string;
  iterations: string;
  warmup: string;
  mmu: boolean;
  pages: string;
}

const argv = parseArguments<Options>(
  "qbench",
  "$0 <file>",
  "benchmark a QLL program",
  {
    options: {
      iterations: {
        alias: "n",
        describe: "number of benchmark iterations",
        type: "string",
        default: "5",
      },
      warmup: {
        alias: "w",
        describe: "number of warmup iterations",
        type: "string",
        default: "1",
      },
      mmu: {
        alias: "m",
        describe: "enable MMU with identity mapping",
        type: "boolean",
        default: false,
      },
      pages: {
        alias: "p",
        describe: "number of MMU pages (requires --mmu)",
        type: "string",
        default: "1",
      },
    },
    positional: {
      name: "file",
      type: "string",
      describe: "the QLL source file to benchmark",
      demandOption: true,
    },
  }
);

interface BenchResult {
  cycles: number;
  timeMs: number;
  cyclesPerSecond: number;
  exitCode: number;
}

interface RunOptions {
  enableMmu: boolean;
  mmuPages: number;
}

async function runOnce(binary: Memory, options: RunOptions): Promise<BenchResult> {
  const peripherals: Peripheral[] = [
    new TimerPeripheral(),
    new ClockPeripheral(),
    new DebugBreakPeripheral(),
    new DebugOutputPeripheral(),
  ];

  const vm = new VM({
    debug: false,
    peripherals,
    enableMmu: options.enableMmu,
    mmuPages: options.mmuPages,
  });

  const start = performance.now();
  const exitCode = await vm.run(binary);
  const end = performance.now();

  const timeMs = end - start;
  const cycles = vm.stats.cycles;
  const cyclesPerSecond = cycles / (timeMs / 1000);

  return { cycles, timeMs, cyclesPerSecond, exitCode };
}

function parseCount(name: string, value: string, min: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`--${name} must be an integer >= ${min}, got ${value}`);
  }
  return n;
}

async function main(): Promise<number> {
  const file = argv.file;
  let iterations: number;
  let warmup: number;
  let mmuPages: number;
  try {
    iterations = parseCount("iterations", argv.iterations, 1);
    warmup = parseCount("warmup", argv.warmup, 0);
    mmuPages = parseCount("pages", argv.pages, 1);
  } catch (e: any) {
    console.error(`error: ${e.message}`);
    return 1;
  }
  const enableMmu = argv.mmu;

  // Compile
  const mmuInfo = enableMmu ? ` (MMU enabled, ${mmuPages} pages)` : "";
  console.log(`Compiling ${file}...${mmuInfo}`);
  let binary: Memory;
  try {
    const module = path.basename(file, path.extname(file));
    binary = (await buildQLLFiles([file], "bare", module)).binary;
  } catch (e: any) {
    if (e instanceof BuildError) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
  console.log(`Binary size: ${binary.length * 4} bytes\n`);

  const runOptions: RunOptions = { enableMmu, mmuPages };

  // Warmup
  if (warmup > 0) {
    console.log(`Warmup (${warmup} iteration${warmup > 1 ? "s" : ""})...`);
    for (let i = 0; i < warmup; i++) {
      await runOnce(binary, runOptions);
    }
  }

  // Benchmark
  console.log(`Running ${iterations} iteration${iterations > 1 ? "s" : ""}...\n`);
  const results: BenchResult[] = [];

  for (let i = 0; i < iterations; i++) {
    const result = await runOnce(binary, runOptions);
    results.push(result);
    console.log(
      `  [${i + 1}] ${result.cycles.toLocaleString()} cycles in ${result.timeMs.toFixed(2)}ms ` +
      `(${(result.cyclesPerSecond / 1_000_000).toFixed(2)} MHz) exit=${result.exitCode}`
    );
  }

  // Statistics
  const times = results.map((r) => r.timeMs);
  const rates = results.map((r) => r.cyclesPerSecond);
  const cycles = results[0].cycles;

  const avgTime = times.reduce((a, b) => a + b, 0) / times.length;
  const minTime = Math.min(...times);
  const maxTime = Math.max(...times);

  const avgRate = rates.reduce((a, b) => a + b, 0) / rates.length;
  const minRate = Math.min(...rates);
  const maxRate = Math.max(...rates);

  console.log("\n--- Results ---");
  console.log(`Cycles:     ${cycles.toLocaleString()}`);
  console.log(`Time:       ${avgTime.toFixed(2)}ms avg (${minTime.toFixed(2)}ms - ${maxTime.toFixed(2)}ms)`);
  console.log(`Throughput: ${(avgRate / 1_000_000).toFixed(2)} MHz avg (${(minRate / 1_000_000).toFixed(2)} - ${(maxRate / 1_000_000).toFixed(2)} MHz)`);

  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`error: ${e}`);
    if (e.stack) {
      console.error(e.stack);
    }
    process.exit(1);
  });
