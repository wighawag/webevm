#!/usr/bin/env bash
# SPIKE (spike/evm2-engine): make every `revm-wasm` consumer in THIS checkout
# load another artifact that speaks revm-wasm's ABI (e.g. the evm2 build from
# revm-wasm branch spike/evm2), so the whole test suite runs on it unchanged.
#
#   scripts/swap-engine-wasm.sh /path/to/evm2.wasm   # swap in
#   pnpm install --force                              # restore the real one
#
# The file in node_modules is a hard link into pnpm's global store, so it is
# removed first and the copy is a new inode: the store is never written.
set -euo pipefail
cd "$(dirname "$0")/.."
src="$(readlink -f "$1")"
for dest in node_modules/.pnpm/revm-wasm@*/node_modules/revm-wasm/wasm/revm.wasm; do
	rm "$dest"
	cp "$src" "$dest"
	echo "swapped: $dest"
done
