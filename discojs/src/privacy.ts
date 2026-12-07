import type { WeightsContainer } from "#weights/index";
import { randomNormal } from "#utils/random";

import type { WeightNormHistory } from "#training/types";

/** ALDP-FL implementation */
// Conditions need to be added for the first three epochs -> get the avg update from all of the available previous updates
export function getClippingRadius(
  weightNormHistory: WeightNormHistory,
  defaultClippingRadius: number,
): number[] {
  const WINDOW_SIZE = 3;
  const MIN_RADIUS = 1e-12;

  const radii = weightNormHistory.map((norms) => {
    const recent = norms.slice(-WINDOW_SIZE);
    const avg = recent.reduce((sum, n) => sum + n, 0) / recent.size;

    return Math.max(MIN_RADIUS, Math.min(avg, defaultClippingRadius));
  });

  // Convert List<number> to number[]
  return radii.toArray();
}

/** Optimized Gaussian noise using a clipping radius calculation of ALDP-FL for adaptive local differential privacy in federated learning,
 *  https://www.nature.com/articles/s41598-025-12575-6 */
/** Implementation of historical moving average based clipping radius calculation */
export function addOptimalNoise(
  weightUpdates: WeightsContainer,
  epsilon: number,
  delta: number,
  clippingRadius: number[],
): WeightsContainer {
  /**
   * In the original paper, the sensitivity is given as 2 * clippingRadius / d, though the meaning of d is unclear.
   * We believe the L2 sensitivity of the gradient update is 2 * clippingRadius.
   */
  // apply different sensitivity and noise to each of the layer
  // clippingRadius is now number[]
  const sens = clippingRadius.map((r) => 2 * r);
  const sigmas = sens.map(
    (s) => (s * Math.sqrt(2 * Math.log(1.25 / delta))) / epsilon,
  );
  const clippedWeights = clipNorm(weightUpdates, clippingRadius);
  // a cryptographic source, otherwise the noise could be predicted and removed
  const noise = clippedWeights.generateLike((size, i) =>
    randomNormal(size, sigmas[i]),
  );

  try {
    return clippedWeights.add(noise);
  } finally {
    clippedWeights.dispose();
    noise.dispose();
  }
}

/**
 * Keep weights' norm within radius
 **/
export function clipNorm(
  weights: WeightsContainer,
  radius: number[],
): WeightsContainer {
  /**
   * If radius.length === 1, interpret radius[0] as a global clipping radius (BFT)
   * If radius.length === numLayers, apply per-layer clipping (DP)
   */
  const norms = weights.norms();
  if (radius.length !== norms.length)
    throw new Error(
      `radius length mismatch: got ${radius.length}, expected ${norms.length}`,
    );

  // Check the invalid radius value
  if (radius.some((r) => !Number.isFinite(r) || r <= 0))
    throw new Error("Invalid radius value");

  /** Apply different clipping radius to each layer in the WeightsContainer */
  return weights.mul(norms.map((n, i) => 1 / Math.max(1, n / radius[i])));
}
