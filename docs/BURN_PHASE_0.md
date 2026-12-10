# Burn transition, Phase 0: decouple weights from TF.js

Breakdown of [Phase 0](./BURN_TRANSITION.md#phase-0-decouple-weights-from-tfjs): weights become plain arrays, and the aggregators and differential privacy stop depending on TF.js.

## Scope

| File                                                  | TF.js use today                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------ |
| `weights/weights_container.ts`                        | Stores `tf.Tensor`s, all arithmetic                                |
| `weights/aggregation.ts`                              | `sum`, `diff`, `avg`                                               |
| `privacy.ts`                                          | Norms, clipping, noise from `tf.randomNormal`                      |
| `aggregator/byzantine.ts`                             | Norms, centered clipping, momentum                                 |
| `aggregator/percentile_clipping.ts`                   | Norm, read back with the blocking `dataSync`                       |
| `aggregator/secure_history.ts`                        | Moving average                                                     |
| `aggregator/secure.ts`                                | Shares from `tf.randomUniform` seeded with 47 bits                 |
| `training/trainer.ts`                                 | `tf.zerosLike` in the privacy code                                 |
| `serialization/weights.ts`                            | `t.data()` to encode, `tf.tensor` to decode                        |
| `models/tfjs.ts`, `models/implementations/gpt/gpt.ts` | Weights getter and setter: where weights enter and leave the model |

`serialization/model.ts` stores the TF.js model format and stays until Phase 6.

## Steps

1. **Read weights asynchronously.** `get weights()` becomes `getWeights(): Promise<WeightsContainer>`, because copying weights off the GPU is asynchronous in the browser, for TF.js on WebGL and for Burn on WebGPU. The setter becomes `setWeights(ws)` and stays synchronous: a setter without its getter would still type-check on read but return `undefined`. Callers: the trainer, `disco.ts`, both clients, the server's `training_router.ts`.
2. **Route all weight math through `WeightsContainer`.** Add the methods callers lack: `norms()` per layer and `norm()` in total, `zerosLike()`, `generateLike()` to build a container of the same shapes from given values, and per-layer factors in `mul()`, which no longer takes a tensor. Only the container imports TF.js. Privacy noise and secure-aggregation shares come from `crypto.getRandomValues` (`utils/random.ts`), which also fixes the non-cryptographic noise used today. See [the trade-offs](#step-2-trade-offs).
3. **Store weights as `{ shape, data: Float32Array }`.** The container uses plain loops and the weight serializer drops TF.js. `tfjs.ts` and `gpt.ts` convert at the boundary through `models/tfjs_weights.ts`, which disposes of the tensors it builds to set weights. `equals()` and the weight `encode()` become synchronous. See [the trade-offs](#step-3-trade-offs).
4. **Remove the memory bookkeeping.** Plain arrays need no `dispose()` or `try/finally` around weights: `WeightsContainer.dispose()` and `Aggregator.dispose()` go, with about 155 calls, 50 of them in the aggregators. So do the `clone()`s that only gave each owner its own copy to dispose, then `clone()` itself, and the 25 `tf.memory()` leak checks on weights in 8 test files. The leak checks on models stay, as models are still TF.js. See [the trade-offs](#step-4-trade-offs).
5. **Enforce, measure, document.** An ESLint `no-restricted-imports` rule forbids `@tensorflow/*` in `weights/`, `aggregator/`, `privacy.ts`, `serialization/weights.ts` and `utils/random.ts`, which privacy and secure aggregation draw from, with their specs. Time the implementation against the build before Phase 0 (see [Performance](#performance)). Timing showed noise generation paying for a callback per value in `utils/random.ts`: its loops are now inlined. Update [DISCOJS.md](./DISCOJS.md) (`WeightsContainer`, memory management) and [PRIVACY.md](./PRIVACY.md) (random source). See [the trade-offs](#step-5-trade-offs).

## Performance

Training doesn't change. Only aggregation, privacy and GPU↔CPU copies do, which take milliseconds to a few seconds per round.

Setup: Apple M2 with 16 GB, TF.js 4.22, Node.js 22 and Chromium, 5 clients, synthetic weights split into 10 equal flat layers. The same harness runs against `discojs` built before Phase 0 (weights as TF.js tensors, columns "TF.js") and after step 5 (plain arrays, columns "plain"). The code and raw results are in [benchmarks/phase0-weights](../benchmarks/phase0-weights/README.md). Each timing is the mean of 3 to 50 repetitions. From 25M parameters on, Node.js collects garbage before each repetition so that one repetition's garbage isn't timed in the next.

Each timing includes the GPU copies the step needs in a real round:

- **Averaging:** a peer decodes the 5 contributions, averages them and sets the result as the model's weights, until the GPU is done.
- **Server averaging:** the server decodes the 5 contributions, averages them and encodes the result.
- **Clip + noise:** the trainer reads the model's weights, clips and noises their difference with the previous round's weights, adds it back and encodes the result to send, then keeps a snapshot of the weights for the next round.

### Browser (WebGL, used by the webapp worker)

| Model           | Averaging, TF.js | Averaging, plain | Clip + noise, TF.js | Clip + noise, plain |
| --------------- | ---------------- | ---------------- | ------------------- | ------------------- |
| 0.1M params     | 11 ms            | 6 ms             | 16 ms               | 1.8 ms              |
| 5M (`gpt-nano`) | 58 ms            | 37 ms            | 142 ms              | 87 ms               |
| 25M             | 283 ms           | 163 ms           | 676 ms              | 429 ms              |

Plain arrays are 1.5–1.9× faster on GPT sizes and 9× on clip + noise for small models: with TF.js, each contribution is uploaded to the GPU only to compute cheap operations like averaging or clipping, which doesn't make up for the upload time. Repeated runs of each build stayed within 7% of each other.

### Server (Node.js, federated averaging)

| Model        | `tfjs-node` | Plain     | TF.js CPU backend |
| ------------ | ----------- | --------- | ----------------- |
| 0.1M params  | 1.2 ms      | 0.8 ms    | 6.2 ms            |
| 5M           | 19 ms       | 35 ms     | 273 ms            |
| 25M          | 84 ms       | 171 ms    | 1372 ms           |
| GPT-2 (124M) | 1.0–2.1 s   | 1.0–2.3 s | 8.9–9.8 s         |

`tfjs-node` runs multithreaded native code, so plain loops are about 2× slower from 5M to 25M parameters. At GPT-2 size, both are bound by memory rather than by the loops: the contributions and their decoded copies take 5 GB, and the same run varies by up to 2× on this 16 GB machine, so the two builds can't be told apart. A GPT-2 round takes 1–2 s with 5 clients and grows linearly with their number. If that matters, the aggregator can add each contribution to a running sum when it arrives instead of averaging at the end, which also holds one decoded contribution at a time instead of all of them.

### CLI (Node.js, `tfjs-node`)

The CLI trains on `tfjs-node`, so the trainer's privacy runs there too.

| Model        | Clip + noise, TF.js | Clip + noise, plain |
| ------------ | ------------------- | ------------------- |
| 0.1M params  | 3.5 ms              | 2.7 ms              |
| 5M           | 133 ms              | 130 ms              |
| 25M          | 659 ms              | 642 ms              |
| GPT-2 (124M) | 3.3 s               | 3.6 s               |

Both builds take the same time within noise, and drawing the noise dominates in both.

### Noise generation

Timing the implementation showed noise generation paying for a callback per value in `utils/random.ts`. For 5M values, in Node.js:

| Operation                                 | Callback per value | Inlined loops |
| ----------------------------------------- | ------------------ | ------------- |
| `crypto.getRandomValues` alone            | 3 ms               | 3 ms          |
| `randomUniform` (`utils/random.ts`)       | 78 ms              | 9.5 ms        |
| `randomNormal` (`utils/random.ts`)        | 170 ms             | 99 ms         |
| Box–Muller on `Math.random`, inlined loop | 121 ms             | 118 ms        |
| `norms()`                                 | 4 ms               | 4 ms          |
| `clipNorm` (norms and scaling)            | 9 ms               | 9 ms          |

The cryptographic source is cheap. `randomUniform` spent nearly all of its time calling a callback per value, so `utils/random.ts` now loops over each chunk of random words directly: uniforms are 8× faster and normals 1.7× faster, which brought clip + noise for 5M from 178 ms to 121 ms on the CPU. What remains in `randomNormal` is Box–Muller's logarithm, square root, sine and cosine. Secure aggregation draws one share per peer per round with `randomUniform`: about 0.24 s per share for GPT-2 rather than 1.9 s, extrapolating linearly.

### Other effects

- **One extra GPU readback per round** when privacy or Byzantine clipping is on: the trainer's snapshot of the weights for the next round moves to the CPU instead of staying a GPU clone. It's included in the clip + noise timings.

### Step 2 trade-offs

- **Blocking norm readback until step 3.** `aggregate()` is synchronous, so `norms()` read values back with `dataSync()`. On WebGL this blocked the training worker, not the UI, where privacy clipping used the async `data()` before. Step 3 removes the readback: norms are computed on the arrays.
- **Clipping scales in float64.** Norms and clipping factors are computed in JavaScript rather than in float32 tensors, so results can differ in the last bits. No existing test needed a wider margin.
- **Bounded Gaussian noise.** Box–Muller over 32-bit uniforms caps noise samples at about 6.7σ, beyond which a normal variable falls with probability about 3·10⁻¹¹.
- **Uniform shares lose their seed.** Each share value is drawn from the cryptographic source instead of `tf.randomUniform` seeded with 47 random bits.

### Step 3 trade-offs

- **Local training copies the model every round.** `getWeights()` now copies the weights to the CPU instead of returning the model's variables, and `setWeights()` uploads them back. Federated and decentralized rounds already did both to encode and decode the weights. A local round used to cost nothing and now moves the whole model GPU→CPU→GPU, holding the CPU copy until the round ends.
- **Weights can be overwritten by mistake.** A `Float32Array` is mutable where a tensor wasn't, and on the CPU backend TF.js shares it with the model's variables instead of copying it (WebGL and `tfjs-node` copy). Code writing into a weight's `data` would silently change other containers or the model. Nothing does today, and the container doesn't copy defensively, which would cost another copy of the model.
- **A failed send skips the remaining peers.** Encoding is synchronous, so the decentralized client sends its payloads in a plain loop. If sending to one peer throws, the following peers don't get their payload, where they did before. The round fails in both cases.

### Step 4 trade-offs

- **A stray write now corrupts more state.** Without the ownership clones, one container is shared by several holders. Aggregators keep contributions as given. They send the same container to every node and keep the aggregate they return as their previous aggregate. The decentralized client keeps the trainer's weights as the model it sends to newcomers, and the local client returns its input. Writing into a weight's `data` would now also change aggregator history (Byzantine momentums, previous aggregates) and every peer's payload, not only one copy. Only a doc comment on `WeightsContainer` forbids it: `readonly` on `Weight` doesn't make a `Float32Array` read-only.
- **Tests no longer catch retained weights.** Garbage-collected memory can't be counted the way `tf.memory()` counts tensors, so the leak checks go with nothing to replace them. One of them, on the Byzantine aggregator, also checked that its history stayed the same size across rounds. Nothing checks that now, so a map that grows each round, such as momentums of departed nodes that are never removed, would go unnoticed.
- **Closing no longer frees the aggregator's state.** `Disco.close()` and the server's session reset used to drop buffered contributions and the Byzantine and history state. Now they stay alive as long as something references the closed `Disco` or aggregator. The webapp worker and the CLI drop that reference right after closing, so nothing is held today.
- **Intermediates are freed when the GC decides.** Clipping diffs, noise and partial sums used to be disposed as soon as they were consumed. Now they stay allocated until collected, so peak memory during aggregation depends on GC timing rather than on the code. Centered clipping, for example, no longer frees each unclipped diff before computing the next.

### Step 5 trade-offs

- **Slower than `tfjs-node` on the server.** Federated averaging is about 2× slower than with `tfjs-node` from 5M to 25M parameters, and GPT-2 rounds are memory-bound either way at 1–2 s with 5 clients.
- **Burn won't recover these costs.** [BURN_TRANSITION.md](./BURN_TRANSITION.md) draws the boundary between TypeScript and Rust at the model and its weights. Aggregation, clipping, noise and secure-aggregation shares stay plain TypeScript on `WeightsContainer` in every later phase, and the server keeps averaging in JavaScript, as the planned native build targets training in the CLI. Burn on WebGPU also still needs an asynchronous readback each round, and its CPU fallback a copy out of WebAssembly memory. The slowdowns measured here thus last after the transition unless they're addressed in TypeScript, for example with a running sum in the aggregator, or by moving the weight math into the Rust crate. The latter would bring WebAssembly SIMD and noise on WebGPU, but give up the backend independence this phase builds, and Burn's random generator would have to be replaced by a cryptographic source.
- **The memory guide still teaches tensors.** Models, training and preprocessing still use TF.js until Phase 6, so the TF.js memory management section of DISCOJS.md stays, now scoped to them, next to a new section on plain weights. Contributors read two memory models side by side until then.

## Open points

- **Numerical tolerances.** The math moved from float32 in TF.js to float64 in JavaScript, stored as float32: norms and clipping factors in step 2, the remaining arithmetic in step 3. No existing test needed a wider margin.
- **Testing random behaviour.** A cryptographic source can't be seeded, so tests check statistics: the mean and standard deviation of 10⁴ to 10⁵ samples, within bounds about 5 standard errors wide.
- **GPT memory.** Weights copied to the CPU each round add memory, to check on the larger GPT models.
- **Vetted privacy noise.** Gaussian noise computed in floating point, as `utils/random.ts` does and `tf.randomNormal` did, leaks through its low-order bits and can break the differential-privacy guarantee ([Mironov, 2012](https://dl.acm.org/doi/10.1145/2382196.2382264)). A discrete Gaussian sampler avoids it ([Canonne, Kamath and Steinke, 2020](https://arxiv.org/abs/2004.00010)). No mature JavaScript library offers one, but the [OpenDP](https://opendp.org) Rust crate does. Once Phase 1 adds the Rust package, it could be compiled to WebAssembly to draw the noise, at the cost of moving privacy across the boundary between TypeScript and Rust, which this phase keeps it out of.
