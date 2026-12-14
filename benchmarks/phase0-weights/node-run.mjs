// Times one round in Node.js and prints it as a tab-separated row:
// build, backend, task, parameters, mean milliseconds.
//
//   node --expose-gc node-run.mjs <tfjs|plain> <tensorflow|cpu> <server|clip> <params> <reps>
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { clipNoise, serverAveraging } from "./harness.mjs";

const [build, backend, task, params, reps] = process.argv.slice(2);
const discojs = fileURLToPath(
  new URL(
    build === "tfjs" ? "./baseline/discojs/" : "../../discojs/",
    import.meta.url,
  ),
);

// resolved from the build's own directory, so that both builds share the
// repository's TF.js and its tfjs-node backend registers in the same engine
const require = createRequire(`${discojs}package.json`);
const tf = require("@tensorflow/tfjs");
if (backend === "tensorflow")
  createRequire(`${discojs}../package.json`)("@tensorflow/tfjs-node");
await tf.setBackend(backend);

const weights = await import(`${discojs}dist/weights/index.js`);
const serialization = await import(`${discojs}dist/serialization/weights.js`);
const privacy = await import(`${discojs}dist/privacy.js`);
const lib = {
  build,
  WeightsContainer: weights.WeightsContainer,
  avg: weights.avg,
  encode: serialization.encode,
  decode: serialization.decode,
  addOptimalNoise: privacy.addOptimalNoise,
};

const ms =
  task === "server"
    ? await serverAveraging(lib, Number(params), Number(reps))
    : await clipNoise(lib, tf, Number(params), Number(reps));
console.log([build, backend, task, params, ms.toFixed(1)].join("\t"));
