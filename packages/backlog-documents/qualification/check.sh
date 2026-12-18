#!/usr/bin/env bash
# Run inside the locked env shell, from any directory. No commits or real-index edits.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
base=${1:?Pass the exact intended comparison base commit}
git -C "$root" rev-parse --verify "$base^{commit}" >/dev/null
tmp=$(mktemp -d "$HOME/backlog-range-check.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
# A private index includes new candidate files, unlike an empty worktree diff.
export GIT_INDEX_FILE="$tmp/index"
git -C "$root" read-tree HEAD
git -C "$root" add -A -- .
git -C "$root" diff --cached --check "$base" --
unset GIT_INDEX_FILE
cd "$root/packages/backlog-documents"
node --version
npm --version
timeout 120 npm ci --ignore-scripts --no-audit --no-fund
NODE_OPTIONS=--max-old-space-size=192 timeout 60 npm run check
NODE_OPTIONS=--max-old-space-size=256 timeout 60 npm test
timeout 60 bash qualification/verify-upstream.sh
