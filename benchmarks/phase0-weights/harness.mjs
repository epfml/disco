// Rounds timed against both `discojs` builds, shared by the Node.js and browser runners.
//
// `lib` gathers what a round needs from the build under test:
// { build, WeightsContainer, avg, encode, decode, addOptimalNoise }, where
// `build` is "tfjs" for the build before Phase 0, whose containers hold TF.js
// tensors, and "plain" for the current one, whose containers hold arrays.

export const CLIENTS = 5;
export const LAYERS = 10;

// Below this size, a forced collection leaves the heap cold and inflates the
// timing more than leftover garbage would.
const FORCE_GC_FROM = 25e6;

function randomArrays(params) {
  const size = Math.floor(params / LAYERS);
  return Array.from({ length: LAYERS }, () => {
    const a = new Float32Array(size);
    for (let i = 0; i < size; i++) a[i] = Math.random() - 0.5;
    return a;
  });
}

// containers of the "plain" build have no `dispose`
const dispose = (...containers) => containers.forEach((c) => c?.dispose?.());

async function time(params, reps, fn) {
  await fn(); // warm-up: shader compilation and JIT
  let total = 0;
  for (let r = 0; r < reps; r++) {
    // `gc` exists in Node.js with --expose-gc only: collect the previous
    // repetition's garbage now rather than while timing
    if (params >= FORCE_GC_FROM) globalThis.gc?.();
    const start = performance.now();
    await fn();
    total += performance.now() - start;
  }
  return total / reps;
}

async function encodedContributions(lib, params) {
  const ret = [];
  for (let i = 0; i < CLIENTS; i++) {
    const c = new lib.WeightsContainer(randomArrays(params));
    ret.push(await lib.encode(c));
    dispose(c);
  }
  return ret;
}

// GPU operations run in order, so reading one value of the last variable
// waits for every earlier one without copying the whole model back.
async function waitForGPU(vars) {
  const one = vars[vars.length - 1].slice([0], [1]);
  await one.data();
  one.dispose();
}

function setWeights(lib, tf, vars, ws) {
  if (lib.build === "tfjs") vars.forEach((v, i) => v.assign(ws.weights[i]));
  else
    tf.tidy(() =>
      vars.forEach((v, i) =>
        v.assign(tf.tensor(ws.weights[i].data, [...ws.weights[i].shape])),
      ),
    );
}

// As the model's weight getter does in each build: a GPU clone before
// Phase 0, a copy to the CPU after.
async function getWeights(lib, vars) {
  if (lib.build === "tfjs")
    return new lib.WeightsContainer(vars.map((v) => v.clone()));
  return new lib.WeightsContainer(
    await Promise.all(
      vars.map(async (v) => ({ shape: v.shape, data: await v.data() })),
    ),
  );
}

/** Server: decodes the contributions, averages them and encodes the result. */
export async function serverAveraging(lib, params, reps) {
  const payloads = await encodedContributions(lib, params);
  return time(params, reps, async () => {
    const decoded = payloads.map((p) => lib.decode(p));
    const result = lib.avg(decoded);
    await lib.encode(result);
    dispose(result, ...decoded);
  });
}

/** Peer: decodes the contributions, averages them and sets the result as the model's weights. */
export async function peerAveraging(lib, tf, params, reps) {
  const vars = randomArrays(params).map((a) => tf.variable(tf.tensor(a)));
  const payloads = await encodedContributions(lib, params);
  const ms = await time(params, reps, async () => {
    const decoded = payloads.map((p) => lib.decode(p));
    const result = lib.avg(decoded);
    setWeights(lib, tf, vars, result);
    await waitForGPU(vars);
    dispose(result, ...decoded);
  });
  vars.forEach((v) => v.dispose());
  return ms;
}

/**
 * Trainer with differential privacy: reads the model's weights, clips and
 * noises their difference with the previous round's weights, adds it back and
 * encodes the result to send, then keeps a snapshot for the next round.
 */
export async function clipNoise(lib, tf, params, reps) {
  const vars = randomArrays(params).map((a) => tf.variable(tf.tensor(a)));
  const previous = new lib.WeightsContainer(randomArrays(params));
  const radius = Array(LAYERS).fill(1);
  const ms = await time(params, reps, async () => {
    const current = await getWeights(lib, vars);
    const update = current.sub(previous);
    const noised = await lib.addOptimalNoise(update, 1, 1e-5, radius);
    const sent = previous.add(noised);
    await lib.encode(sent);
    const snapshot = await getWeights(lib, vars);
    dispose(current, update, noised, sent, snapshot);
  });
  vars.forEach((v) => v.dispose());
  dispose(previous);
  return ms;
}
