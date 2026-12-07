# TF.js vs Burn training benchmark

Code for the benchmark described in [docs/BURN_BENCHMARK.md](../../docs/BURN_BENCHMARK.md). It runs outside of DISCO.

| Path                                       | Content                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `src/lib.rs`                               | Burn models (small and large CNN), training loop, WebAssembly entry point |
| `src/main.rs`                              | Native runner, configured with environment variables                      |
| `node-run.mjs`                             | Node.js runner for the WebAssembly build, same interface as `src/main.rs` |
| `web/tfjs-worker.js`, `web/burn-worker.js` | Browser workers training with TF.js or Burn                               |
| `web/bench.html`                           | Browser suite: every browser configuration, 3 interleaved repetitions     |
| `web/index.html`                           | Single browser run, for debugging                                         |
| `native-suite.sh`                          | Native and Node.js suite: 3 interleaved repetitions                       |
| `summarize.py`                             | Aggregates JSONL results into the tables of the report                    |
| `results/`                                 | Raw results of the reported run                                           |

## Running

Build everything and download MNIST (about 10 minutes the first time):

```bash
./setup.sh
```

Run the native and Node.js suite, with nothing else running on the machine:

```bash
./native-suite.sh > results/native-results.jsonl
```

Serve the page and open `http://localhost:8765/bench.html` in a browser with WebGPU. When the page shows `done`, save `JSON.stringify` of each entry of `window.suite.results` as one line in `results/browser-results.jsonl`.

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory web
```

Then aggregate:

```bash
python3 summarize.py results/native-results.jsonl results/browser-results.jsonl
```

The native and Node.js runners read `DEVICE` (`cpu` or `gpu`), `MODEL` (`small` or `large`), `TRAIN_N` (training subset size), `RAYON_NUM_THREADS` and `SYNC=epoch` (read metrics once per epoch); the Node.js runner ignores `DEVICE` and `RAYON_NUM_THREADS` as it always trains on one CPU thread:

```bash
MODEL=small TRAIN_N=10000 node node-run.mjs data 2
```

The single-run page takes `?run=tfjs|tfjs-cpu|burn|burn-gpu&epochs=N&sync=epoch`.
