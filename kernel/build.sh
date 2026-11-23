#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# By default, run the tools from source; with --compiled, use the bundled
# tools produced by ../build.sh.
QLLC_PATH="../bin/qllc.ts"
QASM_PATH="../bin/qasm.ts"
if [ "${1-}" == "--compiled" ]; then
  QLLC_PATH="../build/qllc"
  QASM_PATH="../build/qasm"
fi

echo "Compiling kernel..."
${QLLC_PATH} --target=none kernel.qll alloc.qll support.qll scheduler.qll peripherals.qll process.qll memory.qll fs.qll syscall.qll console.qll shell.qll block.qll wait.qll ../shared/std.qll ../shared/alloc.qll ../shared/buffered.qll

echo "Assembling kernel..."
${QASM_PATH} --target=none -o kernel.qbin support.qasm out.qasm
