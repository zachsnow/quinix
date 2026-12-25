/**
 * Shared compile/assemble helpers for the CLI tools.
 */
import { AssemblyProgram } from "@/assembly/assembly";
import { Memory } from "@/lib/types";
import { Messages } from "@/lib/util";
import { USER_ABORT_INTERRUPT } from "@/lowlevel/compiler";
import { LowLevelProgram } from "@/lowlevel/lowlevel";
import { Program } from "@/vm/instructions";
import { getTargetIncludes, Target } from "@server/cli";
import { readFiles } from "@server/fs";

/**
 * Thrown when a build step fails with diagnostics that have already been
 * formatted for the user.
 */
class BuildError extends Error { }

/**
 * Formats a syntax error (one with a location), or returns undefined.
 */
function formatSyntaxError(e: any): string | undefined {
  if (e && e.location) {
    return `${e.location.filename}(${e.location.start.line})[${e.location.start.column}]: ${e.message}`;
  }
  return undefined;
}

/**
 * Parses, typechecks and compiles the given QLL files, preceded by the
 * target's auto-included QLL files.
 */
async function compileQLLFiles(
  files: string[],
  target: Target,
  module: string,
): Promise<{ messages: Messages; assembly?: AssemblyProgram }> {
  const filenames = [...getTargetIncludes(target, ".qll"), ...files];
  const texts = await readFiles(filenames);
  const program = LowLevelProgram.concat(
    texts.map((text, i) => LowLevelProgram.parse(text, filenames[i]))
  );

  const messages = program.typecheck();
  if (messages.errors.length) {
    return { messages };
  }
  const options = target === "user" ? { abortInterrupt: USER_ABORT_INTERRUPT } : {};
  return { messages, assembly: program.compile(module, options) };
}

/**
 * Parses the given QASM files, preceded by the target's auto-included QASM
 * files (the entrypoint must come first).
 */
async function parseQASMFiles(files: string[], target: Target): Promise<AssemblyProgram> {
  const filenames = [...getTargetIncludes(target, ".qasm"), ...files];
  const texts = await readFiles(filenames);
  return AssemblyProgram.concat(
    texts.map((text, i) => AssemblyProgram.parse(text, filenames[i]))
  );
}

/**
 * Assembles the given program (already including any target files).
 */
function assemble(assembly: AssemblyProgram): { messages: Messages; program?: Program } {
  const [messages, program] = assembly.assemble();
  return { messages, program };
}

/**
 * Compiles and assembles the given QLL files for the given target,
 * returning the binary. Throws `BuildError` on failure.
 */
async function buildQLLFiles(
  files: string[],
  target: Target,
  module: string,
): Promise<{ binary: Memory; assembly: AssemblyProgram; warnings: Messages }> {
  let compiled;
  try {
    compiled = await compileQLLFiles(files, target, module);
  } catch (e) {
    const message = formatSyntaxError(e);
    if (message) {
      throw new BuildError(message);
    }
    throw e;
  }
  if (!compiled.assembly) {
    throw new BuildError(`${compiled.messages}`);
  }

  const entrypoint = await parseQASMFiles([], target);
  const assembly = AssemblyProgram.concat([entrypoint, compiled.assembly]);
  const { messages, program } = assemble(assembly);
  if (!program) {
    throw new BuildError(`${messages}`);
  }
  return { binary: program.encode(), assembly: compiled.assembly, warnings: compiled.messages };
}

export {
  assemble,
  BuildError,
  buildQLLFiles,
  compileQLLFiles,
  formatSyntaxError,
  parseQASMFiles
};
