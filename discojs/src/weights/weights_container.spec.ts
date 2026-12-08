import { assert, describe, it } from "vitest";

import { WeightsContainer } from "#weights/index";

function toArrays(ws: WeightsContainer): number[][] {
  return ws.weights.map(({ data }) => Array.from(data));
}

describe("weights container", () => {
  it("equals same weights within margin", () => {
    const a = WeightsContainer.of([1, 2], [3]);
    const b = WeightsContainer.of([1.05, 2], [3]);

    assert.isTrue(a.equals(a));
    assert.isFalse(a.equals(b));
    assert.isTrue(a.equals(b, 0.1));
  });

  it("doesn't equal containers of different sizes", () => {
    const a = WeightsContainer.of([1], [2]);
    const b = WeightsContainer.of([1]);

    assert.isFalse(a.equals(b));
    assert.isFalse(b.equals(a));
  });

  it("doesn't equal weights of different shapes", () => {
    // same values, laid out differently
    const a = new WeightsContainer([
      { shape: [2, 1], data: new Float32Array([1, 1]) },
    ]);
    const b = WeightsContainer.of([1, 1]);

    assert.isFalse(a.equals(b));
  });

  it("rejects a shape that doesn't match its values", () => {
    assert.throws(
      () =>
        new WeightsContainer([{ shape: [2, 2], data: new Float32Array(3) }]),
      /doesn't match 3 values/,
    );
  });

  it("adds and subtracts entry-wise", () => {
    const a = WeightsContainer.of([1, 2], [3]);
    const b = WeightsContainer.of([10, 20], [30]);

    assert.deepEqual(toArrays(a.add(b)), [[11, 22], [33]]);
    assert.deepEqual(toArrays(b.sub(a)), [[9, 18], [27]]);
  });

  it("throws on shapes it would otherwise broadcast", () => {
    const a = WeightsContainer.of([1]);
    const b = WeightsContainer.of([1, 1, 1]);

    assert.throws(() => a.add(b), /shape mismatch/);
    assert.throws(() => WeightsContainer.sum([a, b]), /shape mismatch/);
    assert.throws(() => a.sub(WeightsContainer.of([1], [2])), /count mismatch/);
  });

  it("sums into a new container", () => {
    const a = WeightsContainer.of([1, 2], [3]);

    const summed = WeightsContainer.sum([a, a, a]);
    assert.deepEqual(toArrays(summed), [[3, 6], [9]]);
    assert.deepEqual(toArrays(a), [[1, 2], [3]]);
  });

  it("doesn't alias the weights of its operands", () => {
    const a = WeightsContainer.of([1], [2]);
    const results = [
      a.clone(),
      a.mul(1),
      a.add(a.zerosLike()),
      WeightsContainer.sum([a]),
    ];

    for (const result of results)
      result.weights.forEach((w, i) =>
        assert.notStrictEqual(w.data, a.weights[i].data),
      );
  });

  it("computes per-weight and total norms", () => {
    const weights = WeightsContainer.of([3, 4], [0, 12]);

    assert.deepEqual(weights.norms(), [5, 12]);
    assert.equal(weights.norm(), 13);
    assert.deepEqual(WeightsContainer.of().norms(), []);
  });

  it("multiplies by one factor per weight", () => {
    const weights = WeightsContainer.of([1, 2], [3]);

    const scaled = weights.mul([2, -1]);
    assert.isTrue(scaled.equals(WeightsContainer.of([2, 4], [-3])));
    assert.throws(() => weights.mul([2]), /length mismatch/);
  });

  it("generates weights of the same shapes", () => {
    const weights = new WeightsContainer([
      { shape: [2, 3], data: new Float32Array(6).fill(1) },
      { shape: [4], data: new Float32Array(4).fill(1) },
    ]);

    const zeros = weights.zerosLike();
    assert.deepEqual(
      zeros.weights.map((w) => w.shape),
      [[2, 3], [4]],
    );
    assert.equal(zeros.norm(), 0);

    const generated = weights.generateLike((size, i) =>
      new Float32Array(size).fill(i + 1),
    );
    assert.deepEqual(toArrays(generated), [
      [1, 1, 1, 1, 1, 1],
      [2, 2, 2, 2],
    ]);
    assert.throws(
      () => weights.generateLike(() => new Float32Array(1)),
      /length mismatch/,
    );
  });
});
