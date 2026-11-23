#! /usr/bin/env bun
import fs from "fs";
import path from "path";

import { logger } from "@/lib/logger";
import { InternalError } from "@/lib/util";
import { isValidTarget, parseArguments } from "@server/cli";
import { compileQLLFiles, formatSyntaxError } from "./lib/toolchain";

const log = logger("qllc");

interface Options {
  output: string;
  files: string[];
  target: string;
  module: string;
  strict: boolean;
}

const argv = parseArguments<Options>(
  "qllc",
  "$0 <files..>",
  "compile the given files",
  {
    options: {
      output: {
        alias: "o",
        describe: "output path",
        type: "string",
        default: "out.qasm",
        demandOption: false,
      },
      target: {
        alias: "t",
        describe: "target: bare, user, or none",
        type: "string",
        default: "bare",
      },
      module: {
        describe: "module name",
        type: "string",
        default: "",
      },
      strict: {
        describe: "treat warnings as errors",
        type: "boolean",
        default: false,
      },
    },
    positional: {
      name: "files",
      type: "string",
      describe: "the source files to compile",
      array: true,
      demandOption: true,
    },
  }
);

async function main(): Promise<number | undefined> {
  // Validate target
  if (!isValidTarget(argv.target)) {
    console.error(`Error: Invalid target "${argv.target}". Must be bare, user, or none.`);
    process.exit(1);
  }

  // Parse (auto-includes first, then user files), typecheck, and compile.
  const module =
    argv.module || path.basename(argv.output, path.extname(argv.output));
  const { messages, assembly: assemblyProgram } = await compileQLLFiles(argv.files, argv.target, module);
  if (messages.length) {
    process.stderr.write(`${messages}\n`);
  }
  if (!assemblyProgram) {
    return -1;
  }
  if (argv.strict && messages.warnings.length) {
    return -1;
  }
  log.debug(`compiled:\n${assemblyProgram}\n`);

  // Emit compiled code.
  fs.writeFileSync(argv.output, assemblyProgram.toString(true));
}

main()
  .then((r) => {
    process.exit(r || 0);
  })
  .catch((e) => {
    if (e instanceof InternalError) {
      // Compiler error.
      console.error(`error: ${e.message}\n${e.stack}`);
    } else if (e.location) {
      // Syntax error.
      console.error(`error: ${formatSyntaxError(e)}`);
    } else {
      // Uknown error.
      console.error(`error: unknown: ${e}\n${e.stack}`);
    }
    process.exit(-1);
  });
