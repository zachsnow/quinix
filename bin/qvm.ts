#! /usr/bin/env bun
import fs from "fs";
import path from "path";

import { logger } from "@/lib/logger";
import { Address, Memory } from "@/lib/types";
import { Program } from "@/vm/instructions";
import { Breakpoint, Watchpoint } from "@/vm/vm";
import { parseArguments } from "@server/cli";
import {
  createMachine,
  MACHINE_OPTIONS,
  MachineArguments,
  MachineError,
  runMachine,
} from "./lib/machine";

const log = logger("qvm");

///////////////////////////////////////////////////////////////////////
// Configure CLI.
///////////////////////////////////////////////////////////////////////
interface Options extends MachineArguments {
  binary: string;
  break: string;
  "break-write": string;
  watchpoint: string;
  stats: boolean;
}

const argv = parseArguments<Options>(
  "qvm",
  "$0 [binary]",
  "execute the given binary",
  {
    options: {
      ...MACHINE_OPTIONS,
      break: {
        alias: "b",
        describe: "break on address",
        type: "string",
        default: "",
      },
      "break-write": {
        alias: "w",
        describe: "break on write",
        type: "string",
        default: "",
      },
      watchpoint: {
        alias: "W",
        describe: "watch physical address range for writes (e.g. 0x2-0x43)",
        type: "string",
        default: "",
      },
      stats: {
        alias: "s",
        describe: "display statistics",
        type: "boolean",
        default: false,
      },
    },
    positional: {
      name: "binary",
      describe: "the binary to execute",
      type: "string",
      demandOption: false,
    },
  }
);

async function main(): Promise<number> {
  const breakpoints: Breakpoint[] = [];
  if (argv.break) {
    breakpoints.push({
      type: "execute",
      address: Address.parse(argv.break),
    });
  }
  if (argv["break-write"]) {
    breakpoints.push({
      type: "write",
      address: Address.parse(argv["break-write"]),
    });
  }

  const watchpoints: Watchpoint[] = [];
  if (argv.watchpoint) {
    // Parse range format: 0x2-0x43 or 0x42 for single address
    const parts = argv.watchpoint.split("-");
    const low = Address.parse(parts[0]);
    const high = parts.length > 1 ? Address.parse(parts[1]) : low + 1;
    watchpoints.push({
      low,
      high,
      type: "write",
    });
  }

  // Load file as binary, if passed. Otherwise just loads `halt`.
  const filename = argv.binary;
  let programData: Memory;
  if (!filename) {
    programData = new Memory();
  } else {
    if (!filename.endsWith(".qbin")) {
      console.warn(`warning: non-standard extension ${path.extname(filename)}`);
    }
    programData = Memory.fromBytes(fs.readFileSync(filename));
  }
  log.debug(`loaded binary:\n${programData}\n`);
  log.debug(() => `decoded program:\n${Program.decode(programData)}\n`);

  const { vm, cleanup } = createMachine(argv, {
    fileDirectory: filename ? path.dirname(filename) : ".",
    breakpoints,
    watchpoints,
  });

  return runMachine(vm, cleanup, programData, {
    verbose: argv.verbose,
    stats: argv.stats,
  });
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((e) => {
    if (e instanceof MachineError) {
      console.error(`error: ${e.message}`);
    } else {
      console.error(`error: ${e?.message ?? e}`);
      if (argv.verbose && e?.stack) {
        console.error(e.stack);
      }
    }
    process.exit(1);
  });
