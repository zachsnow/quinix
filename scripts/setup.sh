#!/usr/bin/env bash
# Prepares a fresh clone: installs dependencies and generates the parsers,
# kernel, and disk image.
set -euo pipefail

cd "$(dirname "$0")/.."

LOG="${TMPDIR:-/tmp}/quinix-setup.log"

if ! {
    # Bun can fail to fetch packages through a cloud session's proxy; fall
    # back to npm. ts-pegjs declares an older peggy peer than the one we use.
    { bun install --frozen-lockfile ||
        npm install --no-package-lock --no-audit --no-fund --legacy-peer-deps; } &&
    ./build.sh --all
} >"$LOG" 2>&1; then
    echo "Setup failed; last lines of $LOG:"
    tail -20 "$LOG"
    exit 1
fi

echo "Setup done: dependencies installed, ./build.sh --all succeeded."
