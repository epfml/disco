import { describe, expect, it } from "vitest";

import { randomNormal, randomUniform } from "#utils/random";

// more values than `crypto.getRandomValues` fills at once, and an odd count for Box–Muller pairs
const SIZE = 100_001;

function moments(values: Float32Array): { mean: number; std: number } {
  const mean = values.reduce((acc, x) => acc + x, 0) / values.length;
  const variance =
    values.reduce((acc, x) => acc + (x - mean) ** 2, 0) / values.length;
  return { mean, std: Math.sqrt(variance) };
}

// Bounds are about 5 standard errors wide, so the tests are practically never flaky.
describe("randomUniform", () => {
  it("draws uniformly between the bounds", () => {
    const values = randomUniform(SIZE, -2, 6);

    expect(values).toHaveLength(SIZE);
    expect(values.every((x) => x >= -2 && x <= 6)).toBe(true);
    const { mean, std } = moments(values);
    const expectedStd = 8 / Math.sqrt(12);
    expect(Math.abs(mean - 2)).toBeLessThan(
      (5 * expectedStd) / Math.sqrt(SIZE),
    );
    expect(std).toBeCloseTo(expectedStd, 1);
  });
});

describe("randomNormal", () => {
  it("draws from a centered normal distribution", () => {
    const values = randomNormal(SIZE, 3);

    expect(values).toHaveLength(SIZE);
    expect(values.every(Number.isFinite)).toBe(true);
    const { mean, std } = moments(values);
    expect(Math.abs(mean)).toBeLessThan((5 * 3) / Math.sqrt(SIZE));
    expect(Math.abs(std / 3 - 1)).toBeLessThan(5 / Math.sqrt(2 * SIZE));
  });

  it("fills the last value of an odd size", () => {
    // `new Float32Array` starts with zeros, which a missed last value would keep
    const nonZero = Array.from({ length: 20 }, () => randomNormal(3, 1)[2]);
    expect(nonZero.some((x) => x !== 0)).toBe(true);
  });
});
