#!/usr/bin/env bash
# Optional network provenance verification. Never builds/installs an operational CLI.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "$HOME/backlog-source-check.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
git -C "$tmp" init -q
git -C "$tmp" remote add origin https://github.com/backloghq/backlog.git
git -C "$tmp" fetch -q --depth=1 origin b449d9fa975e5773b815f8730aeb17cdf029cfc8
git -C "$tmp" archive FETCH_HEAD src/engine LICENSE | tar -x -C "$tmp"
for file in "$here"/upstream/*.ts; do cmp "$file" "$tmp/src/engine/$(basename "$file")"; done
cmp "$here/LICENSE" "$tmp/LICENSE"
echo 'Exact pinned upstream engine and license verified'
