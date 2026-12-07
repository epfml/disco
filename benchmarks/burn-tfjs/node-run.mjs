// Node.js runner for the WebAssembly build, standing for a CLI that ships Burn as WebAssembly
// instead of a native binary. Same arguments, environment variables and output as src/main.rs.
// Node has no WebGPU, so it trains on the flex CPU backend (single thread, SIMD).
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import init, { WebTrainer } from "./web/pkg-gpu/burn_mnist.js";

const [dir, epochsArg = "2"] = process.argv.slice(2);
if (dir === undefined)
  throw new Error("usage: node node-run.mjs <data dir> [epochs]");

// The package is built for `--target web`, whose default loader fetches the .wasm by URL
await init({
  module_or_path: await readFile(
    new URL("web/pkg-gpu/burn_mnist_bg.wasm", import.meta.url),
  ),
});

const read = (f) => readFile(`${dir}/${f}`);
const [tx, ty, vx, vy] = await Promise.all(
  [
    "train-images-idx3-ubyte",
    "train-labels-idx1-ubyte",
    "t10k-images-idx3-ubyte",
    "t10k-labels-idx1-ubyte",
  ].map(read),
);
const trainN = Number(process.env.TRAIN_N ?? Number.MAX_SAFE_INTEGER);
const trainer = await WebTrainer.create(
  tx,
  ty,
  vx,
  vy,
  42n,
  64,
  false,
  process.env.MODEL === "large",
  trainN,
);

for (let epoch = 1; epoch <= Number(epochsArg); epoch++) {
  const start = performance.now();
  const [loss, trainAcc] = await trainer.train_epoch(
    process.env.SYNC !== "epoch",
  );
  const seconds = (performance.now() - start) / 1000;
  const testAcc = await trainer.test_accuracy();
  console.log(
    JSON.stringify({
      epoch,
      seconds: Number(seconds.toFixed(2)),
      loss: Number(loss.toFixed(4)),
      train_acc: Number(trainAcc.toFixed(4)),
      test_acc: Number(testAcc.toFixed(4)),
    }),
  );
}
