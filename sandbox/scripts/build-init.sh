#!/usr/bin/env bash
# Builds the service's two static helpers:
#   pps-init  the sandbox init bind-mounted into every sandbox (src/runtime/init/pps-init.c)
#   pps-seal  seals and measures extracted image layers with fs-verity (src/images/seal/pps-seal.c)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/bin"
build() {
  cc -static -Os -Wall -Wextra -o "$ROOT/bin/$1" "$ROOT/$2"
  strip "$ROOT/bin/$1" 2>/dev/null || true
  echo "built $ROOT/bin/$1 ($(stat -c%s "$ROOT/bin/$1") bytes)"
}
build pps-init src/runtime/init/pps-init.c
build pps-seal src/images/seal/pps-seal.c
