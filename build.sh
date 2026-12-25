#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Helper function to run peggy with ts-pegjs and custom header
run_peggy() {
    local header_file=$1
    local output=$2
    shift 2
    local inputs=("$@")

    local header_json
    header_json=$(bun -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(process.argv[1], "utf-8")))' "$header_file")

    bun node_modules/.bin/peggy --plugin ts-pegjs \
        --extra-options "{\"tspegjs\": {\"customHeader\": $header_json, \"skipTypeComputation\": true}}" \
        -o "$output" "${inputs[@]}"
}

echo "Building assembly parser..."
run_peggy src/assembly/parser.prelude.ts src/assembly/parser.ts src/assembly/parser.pegjs

echo "Building lowlevel parsers..."

# Create temp directory for concatenated grammar files
GRAMMAR_DIR=$(mktemp -d "${TMPDIR:-/tmp}/quinix.XXXXXX")
trap 'rm -rf "$GRAMMAR_DIR"' EXIT

cat src/lowlevel/types-parser.pegjs src/lowlevel/base-parser.pegjs > "$GRAMMAR_DIR/types.pegjs"
run_peggy src/lowlevel/parser.prelude.ts src/lowlevel/types-parser.ts "$GRAMMAR_DIR/types.pegjs"

cat src/lowlevel/expressions-parser.pegjs src/lowlevel/types-parser.pegjs src/lowlevel/base-parser.pegjs > "$GRAMMAR_DIR/expressions.pegjs"
run_peggy src/lowlevel/parser.prelude.ts src/lowlevel/expressions-parser.ts "$GRAMMAR_DIR/expressions.pegjs"

cat src/lowlevel/statements-parser.pegjs src/lowlevel/expressions-parser.pegjs src/lowlevel/types-parser.pegjs src/lowlevel/base-parser.pegjs > "$GRAMMAR_DIR/statements.pegjs"
run_peggy src/lowlevel/parser.prelude.ts src/lowlevel/statements-parser.ts "$GRAMMAR_DIR/statements.pegjs"

cat src/lowlevel/parser.pegjs src/lowlevel/statements-parser.pegjs src/lowlevel/expressions-parser.pegjs src/lowlevel/types-parser.pegjs src/lowlevel/base-parser.pegjs > "$GRAMMAR_DIR/parser.pegjs"
run_peggy src/lowlevel/parser.prelude.ts src/lowlevel/parser.ts "$GRAMMAR_DIR/parser.pegjs"

echo "Type checking core (no platform deps)..."
bunx tsc -p tsconfig.core.json --noEmit

echo "Type checking browser..."
bunx tsc -p tsconfig.browser.json --noEmit

echo "Type checking server..."
bunx tsc -p tsconfig.server.json --noEmit

# Shared libraries are type-checked when used with a target (bare or user)
# that provides the required dependencies (console::print, etc.)

echo "Building browser bundle..."
mkdir -p build
bun build src/platform/browser/index.ts --target=browser --format=esm --outfile=build/quinix.js

# Bundled tools locate the project root (for shared/, bare/, user/) by
# walking up from build/; set QUINIX_ROOT to override.
echo "Building CLI tools..."
for tool in qasm qllc qrun qvm qdasm qfs qstrings qbench; do
    bun build "bin/${tool}.ts" --target=bun --outfile="build/${tool}"
    chmod +x "build/${tool}"
done

# When --all, build kernel and disk image, too.
if [[ "${1:-}" == "--all" ]]; then
    echo "Building kernel..."
    (cd kernel && ./build.sh)

    echo "Building disk image..."
    (cd image && ./build.sh)
fi

echo "Done."
