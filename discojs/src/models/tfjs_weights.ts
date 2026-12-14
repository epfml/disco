import * as tf from "@tensorflow/tfjs";

import { WeightsContainer } from "#weights/index";

/** Copies the weights of a TF.js model off its backend, asynchronously so that GPU backends don't block. */
export async function readWeights(
  model: tf.LayersModel,
): Promise<WeightsContainer> {
  return new WeightsContainer(
    await Promise.all(
      // `read` returns the variable itself, which the model still owns
      model.weights.map(async (variable) => {
        const value = variable.read();
        return { shape: value.shape, data: await value.data<"float32">() };
      }),
    ),
  );
}

/**
 * Sets the weights of a TF.js model.
 *
 * The CPU backend may share the arrays with the model rather than copy them,
 * which is safe as neither TF.js nor the container write into existing arrays.
 */
export function writeWeights(
  model: tf.LayersModel,
  weights: WeightsContainer,
): void {
  // disposing these temporary tf.tensor doesn't free what the model uses
  tf.tidy(() =>
    model.setWeights(
      weights.weights.map(({ shape, data }) => tf.tensor(data, [...shape])),
    ),
  );
}
