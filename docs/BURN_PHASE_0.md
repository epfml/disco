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
4. **Remove the memory bookkeeping.** Plain arrays need no `dispose()`, `tf.tidy` or `try/finally` around weights (about 48 `dispose` calls in the aggregators alone), nor the ~40 `tf.memory()` leak checks in 9 test files.
5. **Enforce, measure, document.** An ESLint `no-restricted-imports` rule forbids `@tensorflow/*` in `weights/`, `aggregator/`, `privacy.ts` and `serialization/weights.ts`. Update [DISCOJS.md](./DISCOJS.md) (`WeightsContainer`, memory management) and [PRIVACY.md](./PRIVACY.md) (random source).

## Performance

Training doesn't change. Only aggregation, privacy and GPU↔CPU copies do, which take milliseconds to a second per round.

Setup: Apple M2, TF.js 4.22, 5 clients, synthetic weights split into equal flat layers. Each timing includes the GPU copies the step needs in a real round. Each timing is the mean of 3 to 50 repetitions on a single machine.

### Browser (WebGL, used by the webapp worker)

| Model           | Averaging, TF.js | Averaging, plain | Clip + noise, TF.js | Clip + noise, plain |
| --------------- | ---------------- | ---------------- | ------------------- | ------------------- |
| 0.1M params     | 14.2 ms          | 0.8 ms           | 14 ms               | 1.6 ms              |
| 5M (`gpt-nano`) | 58 ms            | 28 ms            | 149 ms              | 74 ms               |
| 25M             | 296 ms           | 149 ms           | 650 ms              | 379 ms              |

Plain arrays are about 2× faster on GPT sizes and 10× on small models: with tfjs, each contribution is uploaded to the GPU only to compute cheap operations like averaging or clipping which doesn't make up for the upload time.

### Server (Node.js, federated averaging including decode and encode)

| Model        | `tfjs-node` | Plain  | TF.js CPU backend |
| ------------ | ----------- | ------ | ----------------- |
| 0.1M params  | 0.7 ms      | 0.7 ms | 5.9 ms            |
| 5M           | 14 ms       | 28 ms  | 268 ms            |
| 25M          | 44 ms       | 152 ms | 1315 ms           |
| GPT-2 (124M) | 449 ms      | 829 ms | 7133 ms           |

`tfjs-node` runs multithreaded native code, so plain loops are 2–3.5× slower. A GPT-2 round still stays under a second with 5 clients and grows linearly, to about 8 s with 50. If that matters, the aggregator can add each contribution to a running sum when it arrives instead of averaging at the end.

### Other effects

- **One extra GPU readback per round** when privacy or Byzantine clipping is on: the trainer's copy of the previous round's weights moves to the CPU. It's included in the browser clip + noise timings.

### Step 2 trade-offs

- **Blocking norm readback until step 3.** `aggregate()` is synchronous, so `norms()` read values back with `dataSync()`. On WebGL this blocked the training worker, not the UI, where privacy clipping used the async `data()` before. Step 3 removes the readback: norms are computed on the arrays.
- **Clipping scales in float64.** Norms and clipping factors are computed in JavaScript rather than in float32 tensors, so results can differ in the last bits. No existing test needed a wider margin.
- **Bounded Gaussian noise.** Box–Muller over 32-bit uniforms caps noise samples at about 6.7σ, beyond which a normal variable falls with probability about 3·10⁻¹¹.
- **Uniform shares lose their seed.** Each share value is drawn from the cryptographic source instead of `tf.randomUniform` seeded with 47 random bits.

### Step 3 trade-offs

- **Local training copies the model every round.** `getWeights()` now copies the weights to the CPU instead of returning the model's variables, and `setWeights()` uploads them back. Federated and decentralized rounds already did both to encode and decode the weights. A local round used to cost nothing and now moves the whole model GPU→CPU→GPU, holding the CPU copy until the round ends.
- **Weights can be overwritten by mistake.** A `Float32Array` is mutable where a tensor wasn't, and on the CPU backend TF.js shares it with the model's variables instead of copying it (WebGL and `tfjs-node` copy). Code writing into a weight's `data` would silently change other containers or the model. Nothing does today, and the container doesn't copy defensively, which would cost another copy of the model.
- **A failed send skips the remaining peers.** Encoding is synchronous, so the decentralized client sends its payloads in a plain loop. If sending to one peer throws, the following peers don't get their payload, where they did before. The round fails in both cases.

## Open points

- **Numerical tolerances.** The math moved from float32 in TF.js to float64 in JavaScript, stored as float32: norms and clipping factors in step 2, the remaining arithmetic in step 3. No existing test needed a wider margin.
- **Testing random behaviour.** A cryptographic source can't be seeded, so tests check statistics: the mean and standard deviation of 10⁴ to 10⁵ samples, within bounds about 5 standard errors wide.
- **GPT memory.** Weights copied to the CPU each round add memory, to check on the larger GPT models.
