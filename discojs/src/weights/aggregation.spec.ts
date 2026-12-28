import * as tf from "@tensorflow/tfjs";
import { assert, describe, it } from "vitest";
import { WeightsContainer } from "#weights/weights_container";
import { avg, weightedAvg, sum, diff } from "#weights/aggregation";

describe("weights aggregation", () => {
  it("avg of weights with two operands", async () => {
    const actual = avg([
      WeightsContainer.of([1, 2, 3, -1], [-5, 6]),
      WeightsContainer.of([2, 3, 7, 1], [-10, 5]),
      WeightsContainer.of([3, 1, 5, 3], [-15, 19]),
    ]);
    const expected = WeightsContainer.of([2, 2, 5, 1], [-10, 10]);

    assert.isTrue(await actual.equals(expected));
  });

  it("avg does not leak intermediate tensors", () => {
    const baseline = tf.memory().numTensors;

    const inputs = [
      WeightsContainer.of([1, 2, 3, -1], [-5, 6]),
      WeightsContainer.of([2, 3, 7, 1], [-10, 5]),
      WeightsContainer.of([3, 1, 5, 3], [-15, 19]),
    ];
    const result = avg(inputs);

    inputs.forEach((input) => input.dispose());
    result.dispose();
    assert.strictEqual(tf.memory().numTensors, baseline);
  });

  it("avg of a single container does not leak intermediate tensors", async () => {
    const baseline = tf.memory().numTensors;

    const input = WeightsContainer.of([1, 2], [3]);
    const result = avg([input]);

    // read values without allocating comparison tensors
    assert.deepStrictEqual(
      await Promise.all(result.weights.map(async (w) => [...(await w.data())])),
      [[1, 2], [3]],
    );
    input.dispose();
    result.dispose();
    assert.strictEqual(tf.memory().numTensors, baseline);
  });

  it("avg does not dispose nor alias its inputs", async () => {
    const inputs = [
      WeightsContainer.of([1, 2], [3]),
      WeightsContainer.of([3, 4], [5]),
    ];
    const result = avg(inputs);

    for (const input of inputs)
      for (const weight of input.weights) assert.isFalse(weight.isDisposed);

    // the result must own fresh tensors, not views of the inputs
    inputs.forEach((input) => input.dispose());
    assert.deepStrictEqual(
      await Promise.all(result.weights.map(async (w) => [...(await w.data())])),
      [[2, 3], [4]],
    );
    result.dispose();
  });

  // coefficients of 1 and 3 give shares of 0.25 and 0.75, which float32 represents exactly
  it("weightedAvg counts each operand proportionally to its coefficient", async () => {
    const actual = weightedAvg(
      [WeightsContainer.of([0, 4], [8]), WeightsContainer.of([4, 0], [0])],
      [1, 3],
    );
    const expected = WeightsContainer.of([3, 1], [2]);

    assert.isTrue(await actual.equals(expected));
  });

  it("weightedAvg with equal coefficients is the same as avg", async () => {
    const inputs = [
      WeightsContainer.of([1, 2, 3, -1], [-5, 6]),
      WeightsContainer.of([3, 4, 7, 1], [-15, 4]),
    ];

    assert.isTrue(await weightedAvg(inputs, [5, 5]).equals(avg(inputs)));
  });

  it("weightedAvg does not leak tensors", () => {
    const baseline = tf.memory().numTensors;

    const inputs = [
      WeightsContainer.of([0, 4], [8]),
      WeightsContainer.of([4, 0], [0]),
    ];
    const result = weightedAvg(inputs, [1, 3]);

    inputs.forEach((input) => input.dispose());
    result.dispose();
    assert.strictEqual(tf.memory().numTensors, baseline);
  });

  it("weightedAvg throws without one coefficient per weight", () => {
    const inputs = [WeightsContainer.of([0]), WeightsContainer.of([4])];

    assert.throws(() => weightedAvg(inputs, [1]));
  });

  // [0, 0] has a zero total, [-1, 2] a positive one despite a negative coefficient,
  // and the two largest finite doubles sum to Infinity
  it.each([
    [[0, 0]],
    [[-1, 2]],
    [[NaN, 1]],
    [[Infinity, 1]],
    [[Number.MAX_VALUE, Number.MAX_VALUE]],
  ])("weightedAvg throws on the invalid coefficients %j", (coefficients) => {
    const inputs = [WeightsContainer.of([0]), WeightsContainer.of([4])];

    assert.throws(() => weightedAvg(inputs, coefficients));
  });

  it("sum of weights with two operands", async () => {
    const actual = sum([
      [[3, -4], [9]],
      [[2, 13], [0]],
    ]);
    const expected = WeightsContainer.of([5, 9], [9]);

    assert.isTrue(await actual.equals(expected));
  });

  it("diff of weights with two operands", async () => {
    const actual = diff([
      [
        [3, -4, 5],
        [9, 1],
      ],
      [
        [2, 13, 4],
        [0, 1],
      ],
    ]);
    const expected = WeightsContainer.of([1, -17, 1], [9, 0]);

    assert.isTrue(await actual.equals(expected));
  });
});
