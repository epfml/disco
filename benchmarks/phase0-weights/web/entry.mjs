// Times the peer and trainer rounds on WebGL, the backend the webapp worker trains on.
// The alias and __BUILD__ come from vite.config.mjs.
import * as tf from "discojs-under-test/node_modules/@tensorflow/tfjs/dist/index.js";
import {
  WeightsContainer,
  avg,
} from "discojs-under-test/dist/weights/index.js";
import {
  encode,
  decode,
} from "discojs-under-test/dist/serialization/weights.js";
import { addOptimalNoise } from "discojs-under-test/dist/privacy.js";

import { clipNoise, peerAveraging } from "../harness.mjs";

const lib = {
  build: __BUILD__,
  WeightsContainer,
  avg,
  encode,
  decode,
  addOptimalNoise,
};
const out = document.getElementById("out");

async function run() {
  await tf.setBackend("webgl");
  for (const [params, reps] of [
    [1e5, 20],
    [5e6, 10],
    [25e6, 5],
  ])
    for (const [task, round] of [
      ["peer", peerAveraging],
      ["clip", clipNoise],
    ]) {
      const ms = await round(lib, tf, params, reps);
      out.textContent += `${[__BUILD__, tf.getBackend(), task, params, ms.toFixed(1)].join("\t")}\n`;
    }
  out.textContent += "done\n";
}

run().catch((e) => {
  out.textContent += `error ${e.stack}\n`;
});
