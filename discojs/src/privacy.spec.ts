import { describe, expect, it } from "vitest";

import { WeightsContainer } from "#weights/index";
import { clipNorm, addOptimalNoise, getClippingRadius } from "#root/privacy";
import * as tf from "@tensorflow/tfjs";
import { List } from "immutable";

async function WSIntoArrays(ws: WeightsContainer): Promise<number[][]> {
  return (await Promise.all(ws.weights.map(async (w) => await w.data()))).map(
    (arr) => [...arr],
  );
}

describe("clipNorm", () => {
  it("clips a single-layer vector using single radius value", async () => {
    const result = clipNorm(WeightsContainer.of([2]), [1]);
    expect(await WSIntoArrays(result)).toEqual([[1]]);
  });

  it("check if it does not change vector when it is already within radius", async () => {
    // norm is smaller than the clipping radius 10
    const result = clipNorm(WeightsContainer.of([3, 4]), [10]);
    expect(await WSIntoArrays(result)).toEqual([[3, 4]]);
  });

  it("applying different clipping radii per layer", async () => {
    const wc = WeightsContainer.of([3, 4], [0, 6]);
    const result = clipNorm(wc, [5, 3]); // apply different clipping radii for each layer

    expect(await WSIntoArrays(result)).toEqual([
      [3, 4],
      [0, 3],
    ]);
  });

  it("does not leak intermediate tensors nor dispose its input", async () => {
    const baseline = tf.memory().numTensors;

    // one layer above the radius (clipped), one within it (kept as-is)
    const input = WeightsContainer.of([2], [0, 6]);
    const result = clipNorm(input, [1, 10]);

    for (const weight of input.weights) expect(weight.isDisposed).toBe(false);

    // the result must own fresh tensors, not views of the input
    input.dispose();
    expect(await WSIntoArrays(result)).toEqual([[1], [0, 6]]);
    result.dispose();
    expect(tf.memory().numTensors).toBe(baseline);
  });
});

describe("addOptimalNoise", () => {
  it("check if the structure is maintained", async () => {
    const weights = WeightsContainer.of([3, 4], [0, 6]);
    const epsilon = 1;
    const delta = 1e-5;
    const radius = [5, 3];

    const result = addOptimalNoise(weights, epsilon, delta, radius);

    const resultArrays = await WSIntoArrays(result);

    // Check the structures of the weights are maintained
    expect(resultArrays[0].length).toBe(2);
    expect(resultArrays[1].length).toBe(2);

    // Check the values are numbers
    expect(Number.isFinite(resultArrays[0][0])).toBe(true);
    expect(Number.isFinite(resultArrays[0][1])).toBe(true);
    expect(Number.isFinite(resultArrays[1][0])).toBe(true);
    expect(Number.isFinite(resultArrays[1][1])).toBe(true);
  });

  it("does not leak intermediate tensors nor dispose its input", async () => {
    const baseline = tf.memory().numTensors;

    const input = WeightsContainer.of([3, 4], [0, 6]);
    const result = addOptimalNoise(input, 1, 1e-5, [5, 3]);

    for (const weight of input.weights) expect(weight.isDisposed).toBe(false);

    // the internally clipped weights must be disposed and the result must own
    // fresh tensors, not views of the input
    input.dispose();
    expect((await WSIntoArrays(result)).flat().every(Number.isFinite)).toBe(
      true,
    );
    result.dispose();
    expect(tf.memory().numTensors).toBe(baseline);
  });
  it("adds noise of the calibrated standard deviation", async () => {
    const size = 10_000;
    const [epsilon, delta, radius] = [1, 1e-5, 1];
    const sigma =
      (2 * radius * Math.sqrt(2 * Math.log(1.25 / delta))) / epsilon;

    // zero updates are within the radius, so the result is pure noise
    const input = WeightsContainer.of(new Float32Array(size));
    const result = addOptimalNoise(input, epsilon, delta, [radius]);
    const [noise] = await WSIntoArrays(result);
    input.dispose();
    result.dispose();

    const mean = noise.reduce((acc, x) => acc + x, 0) / size;
    const std = Math.sqrt(
      noise.reduce((acc, x) => acc + (x - mean) ** 2, 0) / size,
    );
    // bounds are about 5 standard errors wide, so the test is practically never flaky
    expect(Math.abs(mean)).toBeLessThan((5 * sigma) / Math.sqrt(size));
    expect(Math.abs(std / sigma - 1)).toBeLessThan(5 / Math.sqrt(2 * size));
  });
});

describe("getClippingRadius", () => {
  it("correct average clipping radius and default radius", () => {
    const weightNormHistory = List([
      List([2, 4, 6]), // expected average norm is 4
      List([10]),
    ]);

    expect(getClippingRadius(weightNormHistory, 5)).toEqual([4, 5]);
  });

  it("uses smaller window size automatically if needed", () => {
    const weightNormHistory = List([List([2, 4])]);

    // Automatically use window size of 2 instead of 10
    expect(getClippingRadius(weightNormHistory, 10)).toEqual([3]);
  });
});
