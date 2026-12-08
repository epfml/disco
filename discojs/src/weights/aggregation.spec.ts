import * as tf from "@tensorflow/tfjs";
import { assert, describe, it } from "vitest";
import { WeightsContainer } from "#weights/weights_container";
import { avg, sum, diff } from "#weights/aggregation";

describe("weights aggregation", () => {
  it("avg of weights with two operands", () => {
    const actual = avg([
      WeightsContainer.of([1, 2, 3, -1], [-5, 6]),
      WeightsContainer.of([2, 3, 7, 1], [-10, 5]),
      WeightsContainer.of([3, 1, 5, 3], [-15, 19]),
    ]);
    const expected = WeightsContainer.of([2, 2, 5, 1], [-10, 10]);

    assert.isTrue(actual.equals(expected));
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

  it("avg of a single container does not leak intermediate tensors", () => {
    const baseline = tf.memory().numTensors;

    const input = WeightsContainer.of([1, 2], [3]);
    const result = avg([input]);

    assert.deepStrictEqual(
      result.weights.map((w) => Array.from(w.data)),
      [[1, 2], [3]],
    );
    input.dispose();
    result.dispose();
    assert.strictEqual(tf.memory().numTensors, baseline);
  });

  it("avg does not dispose nor alias its inputs", () => {
    const inputs = [
      WeightsContainer.of([1, 2], [3]),
      WeightsContainer.of([3, 4], [5]),
    ];
    const result = avg(inputs);

    // the result must own fresh arrays, not views of the inputs
    for (const input of inputs)
      result.weights.forEach((w, i) =>
        assert.notStrictEqual(w.data, input.weights[i].data),
      );
    assert.deepStrictEqual(
      result.weights.map((w) => Array.from(w.data)),
      [[2, 3], [4]],
    );
    result.dispose();
  });

  it("sum of weights with two operands", () => {
    const actual = sum([
      [[3, -4], [9]],
      [[2, 13], [0]],
    ]);
    const expected = WeightsContainer.of([5, 9], [9]);

    assert.isTrue(actual.equals(expected));
  });

  it("diff of weights with two operands", () => {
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

    assert.isTrue(actual.equals(expected));
  });
});
