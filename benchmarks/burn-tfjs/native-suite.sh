#!/bin/bash
# Native and Node.js runs, repetitions interleaved; one JSON line per run
cd "$(dirname "$0")"
BIN=target/release/burn-mnist
for rep in 1 2 3; do
  for model in small large; do
    if [ $model = small ]; then n=10000; else n=5000; fi
    for runtime in native-cpu1 native-cpu8 native-metal node-wasm; do
      cmd="$BIN"
      case $runtime in
        native-cpu1) env="RAYON_NUM_THREADS=1 DEVICE=cpu";;
        native-cpu8) env="RAYON_NUM_THREADS=8 DEVICE=cpu";;
        native-metal) env="DEVICE=gpu";;
        node-wasm) env=""; cmd="node node-run.mjs";;
      esac
      start=$(python3 -c 'import time;print(time.time())')
      out=$(env $env MODEL=$model TRAIN_N=$n $cmd data 2 2>&1 | tr '\n' ',' )
      end=$(python3 -c 'import time;print(time.time())')
      echo "{\"rep\":$rep,\"model\":\"$model\",\"runtime\":\"$runtime\",\"train_n\":$n,\"wall_s\":$(python3 -c "print(round($end-$start,2))"),\"epochs\":[${out%,}]}"
    done
  done
done
