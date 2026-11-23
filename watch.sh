#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# A failed build shouldn't stop the watcher.
./build.sh || true

echo "Watching..."
fswatch -e "parser\\.ts$" src bin shared bare user | while read -r file; do
  echo "Change detected: $file"

  ./build.sh || echo "Build failed."

  echo "Watching..."
done
