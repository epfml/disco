# Phase 0 weights benchmark

Code for the timings in [docs/BURN_PHASE_0.md](../../docs/BURN_PHASE_0.md#performance). It times aggregation and differential privacy against two builds of `discojs`: the one before Phase 0, whose weights are TF.js tensors (`tfjs`), and the repository's, whose weights are plain arrays (`plain`).

| Path             | Content                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `harness.mjs`    | The timed rounds, shared by both runners and both builds                                            |
| `node-run.mjs`   | Node.js runner: one round, one build, one backend                                                   |
| `node-suite.sh`  | Every Node.js round of the report, one process each                                                 |
| `web/entry.mjs`  | Browser runner on WebGL, bundled once per build by `web/vite.config.mjs`                            |
| `web/bench.html` | Browser page, `?build=tfjs` or `?build=plain`                                                       |
| `setup.sh`       | Builds the baseline into `baseline/`, rebuilds `discojs` and bundles the page                       |
| `results/`       | Raw rows of a run of `node-suite.sh` and of the page: build, backend, round, parameters, mean in ms |

The rounds:

- `server`: the server decodes 5 contributions, averages them and encodes the result.
- `peer`: a peer decodes 5 contributions, averages them and sets the result as the model's weights, until the GPU is done.
- `clip`: the trainer reads the model's weights, clips and noises their difference with the previous round's weights, adds it back, encodes the result to send, and keeps a snapshot of the weights for the next round.

Weights are random, split into 10 equal flat layers.

## Running

Build both versions of `discojs` and the browser bundles, after `pnpm ci` at the repository root:

```bash
./setup.sh
```

The baseline is the parent of the commit whose subject starts with `phase 0 step 1:`. Once the Phase 0 commits are squashed, pass the commit before Phase 0 instead:

```bash
BASE=<commit> ./setup.sh
```

The baseline reuses the repository's `node_modules`, so `setup.sh` stops if `pnpm-lock.yaml` changed since the baseline.

Run the Node.js suite, with nothing else running on the machine:

```bash
./node-suite.sh > results/node-results.tsv
```

A single round, for example clip + noise on 5M parameters with `tfjs-node`, 20 repetitions:

```bash
node --expose-gc node-run.mjs plain tensorflow clip 5e6 20
```

Serve the page and open `http://localhost:8765/bench.html?build=tfjs`, then `?build=plain`, with the page in view: a hidden or background tab is throttled and runs several times slower. When the page shows `done`, copy its rows into `results/browser-results.tsv`.

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory web
```

The report's tables also include earlier runs of the same rounds, made before this folder existed, so they can differ from `results/` by a few percent. GPT-2 sizes are bound by memory: on a 16 GB machine, the same server round varies by up to 2× from one run to the next.
