#! /usr/bin/env bun
import fs from "fs";
import path from "path";

import { parseArguments } from "@server/cli";
import {
  createMachine,
  MACHINE_OPTIONS,
  MachineArguments,
  MachineError,
  runMachine,
} from "./lib/machine";
import { BuildError, buildQLLFiles } from "./lib/toolchain";

interface Options extends MachineArguments {
  file: string;
  keep: boolean;
}

const argv = parseArguments<Options>(
  "qrun",
  "$0 <file>",
  "compile and run the given file; uses --target=bare",
  {
    options: {
      ...MACHINE_OPTIONS,
      keep: {
        describe: "write the intermediate <name>.qasm and <name>.qbin to the current directory",
        type: "boolean",
        default: false,
      },
    },
    positional: {
      name: "file",
      type: "string",
      describe: "the source file to run",
      demandOption: true,
    },
  }
);

async function main(): Promise<number> {
  const file = argv.file;
  const module = path.basename(file, path.extname(file));

  // Compile and assemble in-process.
  let built;
  try {
    built = await buildQLLFiles([file], "bare", module);
  } catch (e) {
    if (e instanceof BuildError) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
  if (built.warnings.length) {
    console.error(`${built.warnings}`);
  }

  if (argv.keep) {
    fs.writeFileSync(`${module}.qasm`, built.assembly.toString(true));
    fs.writeFileSync(`${module}.qbin`, built.binary.toBytes());
  }

  // Run the binary in-process (needed for the SDL display on macOS).
  const { vm, cleanup } = createMachine(argv, { fileDirectory: "." });
  return runMachine(vm, cleanup, built.binary, { verbose: argv.verbose });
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
