#!/bin/zsh
# Run an experiment suite in a run:ai training job on the EPFL RCP cluster:
# load Node from scratch, build the CLI, start a Disco server in the background, run the suite, stop the server
#
# Usage: run_rcp.sh <suite.json> [jobs] [run_experiments.py options, e.g. --timeout 120 --seeds 1]   (suite path relative to cli/src/python)
#
# Needs, once, on scratch: Node installed with nvm in $SCRATCH_HOME/.nvm, and `pnpm install` run in the repo
# with the store in $SCRATCH_HOME/.pnpm-store (the shared /mloscratch/.pnpm-store is read-only for other users)

SUITE=${1:?usage: run_rcp.sh <suite.json> [jobs]}
JOBS=${2:-6}
SCRATCH_HOME=${SCRATCH_HOME:-/mloscratch/homes/$(whoami)}
PYTHON_DIR=${0:A:h}
REPO=${PYTHON_DIR:h:h:h}

export NVM_DIR=$SCRATCH_HOME/.nvm
source $NVM_DIR/nvm.sh  # before set -e: nvm.sh returns non-zero on success in some versions
set -eo pipefail

cd $REPO
pnpm config set store-dir $SCRATCH_HOME/.pnpm-store
pnpm -F "cli..." build  # the CLI and the packages it depends on, server included

LOGS=$REPO/results/${SUITE:t:r}
mkdir -p $LOGS
pnpm -F server start > $LOGS/server.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
until curl -sf -o /dev/null http://localhost:8080/; do
  kill -0 $SERVER 2>/dev/null || { echo "server failed to start, see $LOGS/server.log"; exit 1; }
  sleep 2
done
echo "server ready"

cd $PYTHON_DIR
python3 -u run_experiments.py $SUITE --jobs $JOBS ${@:3}  # -u: print progress to the job logs as it happens
