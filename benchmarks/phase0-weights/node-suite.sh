#!/bin/bash
# Times every Node.js round of the report, one process per round, with nothing else running.
# Prints tab-separated rows: build, backend, task, parameters, mean milliseconds.
set -euo pipefail
cd "$(dirname "$0")"

# parameters and repetitions: fewer repetitions for the sizes that take seconds
for size in "1e5 50" "5e6 20" "25e6 5" "124e6 3"; do
  read -r params reps <<< "$size"
  for round in "tfjs tensorflow server" "tfjs cpu server" "plain tensorflow server" \
    "tfjs tensorflow clip" "plain tensorflow clip"; do
    # --expose-gc lets the harness collect garbage between repetitions;
    # tfjs-node's startup logs go to stderr
    node --expose-gc node-run.mjs $round "$params" "$reps" 2>/dev/null
  done
done
