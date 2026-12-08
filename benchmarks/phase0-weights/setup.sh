#!/bin/bash
# Builds `discojs` before Phase 0 and as it is now, and bundles the browser page for each.
# Requires: `pnpm ci` run at the repository root.
set -euo pipefail
cd "$(dirname "$0")"

# The baseline is the parent of Phase 0's first step, found by its subject so
# that it survives rebases. Pass BASE=<commit> once the steps are squashed.
if [ -z "${BASE:-}" ]; then
  STEP1=$(git log --format=%H --grep='^phase 0 step 1:' -1)
  [ -n "$STEP1" ] || { echo "no 'phase 0 step 1:' commit: pass BASE=<commit before Phase 0>" >&2; exit 1; }
  BASE="$STEP1^"
fi

# The baseline reuses the repository's node_modules, which only fits if no dependency changed since.
if ! git diff --quiet "$BASE" HEAD -- ../../pnpm-lock.yaml; then
  echo "dependencies changed since $BASE: build the baseline in a worktree of $BASE instead" >&2
  exit 1
fi

rm -rf baseline
mkdir baseline
git -C ../.. archive "$BASE" discojs tsconfig.base.json tsconfig.base.lib.json | tar -x -C baseline
ln -s ../../../node_modules baseline/node_modules
ln -s ../../../../discojs/node_modules baseline/discojs/node_modules
(cd baseline/discojs && ../../../../node_modules/.bin/tsc --build tsconfig.lib.json)

# by package name: a path filter would resolve from here, match nothing and still succeed
pnpm -C ../.. -F @epfml/discojs build

for build in tfjs plain; do
  BUILD=$build pnpm -C ../.. -F webapp exec vite build --config "$PWD/web/vite.config.mjs"
done
