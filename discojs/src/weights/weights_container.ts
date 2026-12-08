import { List } from "immutable";

/** A model weight: its values in row-major order and the shape they are laid out in. */
export interface Weight {
  readonly shape: readonly number[];
  readonly data: Float32Array;
}

/** A weight, or the values of a one-dimensional weight. */
export type WeightLike = Weight | ArrayLike<number>;

function isWeight(w: WeightLike): w is Weight {
  return "shape" in w && "data" in w;
}

function sizeOf(shape: readonly number[]): number {
  return shape.reduce((acc, d) => acc * d, 1);
}

function sameShape(a: Weight, b: Weight): boolean {
  return (
    a.shape.length === b.shape.length &&
    a.shape.every((d, i) => d === b.shape[i])
  );
}

/**
 * Immutable list of model weights, stored as plain float32 arrays so that
 * aggregation and privacy don't depend on a tensor library.
 *
 * Every method returns new arrays: callers must not write into the `data` of
 * a weight they got from a container, as other containers may share it.
 */
export class WeightsContainer {
  readonly #weights: List<Weight>;

  /**
   * Builds a container from the given weights, which it takes ownership of without copying.
   * Number arrays are copied into one-dimensional weights.
   * @param weights The weights iterable to build the weights container from
   */
  constructor(weights: Iterable<WeightLike>) {
    this.#weights = List(weights).map((w) => {
      if (!isWeight(w))
        return { shape: [w.length], data: Float32Array.from(w) };
      if (sizeOf(w.shape) !== w.data.length)
        throw new Error(
          `shape [${w.shape.join(", ")}] doesn't match ${w.data.length} values`,
        );
      return w;
    });
  }

  get weights(): readonly Weight[] {
    return this.#weights.toArray();
  }

  /**
   * Adds this weights container with another one. The addition is performed entry-wise.
   * The weights containers must be of the same shape.
   * @param other The other weights container
   * @returns A new summed weights container
   */
  add(other: WeightsContainer): WeightsContainer {
    return this.addScaled(other, 1);
  }

  /**
   * Subtracts another weights container from this one. The subtraction is performed entry-wise.
   * The weights containers must be of the same shape.
   * @param other The other weights container
   * @returns A new subtracted weights container
   */
  sub(other: WeightsContainer): WeightsContainer {
    return this.addScaled(other, -1);
  }

  /**
   * Multiplies every weight by a factor.
   * @param factor A single factor for all weights, or one factor per weight
   * @returns A new multiplied weights container
   */
  mul(factor: number | readonly number[]): WeightsContainer {
    if (typeof factor !== "number" && factor.length !== this.#weights.size)
      throw new Error(
        `factors length mismatch: got ${factor.length}, expected ${this.#weights.size}`,
      );

    return new WeightsContainer(
      this.#weights.map(({ shape, data }, i) => {
        const f = typeof factor === "number" ? factor : factor[i];
        const ret = new Float32Array(data.length);
        for (let j = 0; j < data.length; j++) ret[j] = data[j] * f;
        return { shape, data: ret };
      }),
    );
  }

  /**
   * Computes the Frobenius norm of each weight.
   * Squares are summed in float64, so large weights don't lose the small values.
   */
  norms(): number[] {
    return this.#weights
      .map(({ data }) => {
        let squared = 0;
        for (let i = 0; i < data.length; i++) squared += data[i] * data[i];
        return Math.sqrt(squared);
      })
      .toArray();
  }

  /** Computes the Euclidean norm of all weights taken as a single vector. */
  norm(): number {
    return Math.sqrt(this.norms().reduce((acc, n) => acc + n * n, 0));
  }

  /** Builds a container of zeros with the same shapes as this one. */
  zerosLike(): WeightsContainer {
    return this.generateLike((size) => new Float32Array(size));
  }

  /**
   * Builds a container with the same shapes as this one.
   * @param values Gives the `size` values of the weight at `index`, in row-major order
   */
  generateLike(
    values: (size: number, index: number) => Float32Array,
  ): WeightsContainer {
    return new WeightsContainer(
      this.#weights.map(({ shape, data }, i) => {
        const generated = values(data.length, i);
        if (generated.length !== data.length)
          throw new Error(
            `values length mismatch: got ${generated.length}, expected ${data.length}`,
          );
        return { shape, data: generated };
      }),
    );
  }

  /**
   * Checks that both containers hold weights of the same shapes, entry-wise
   * equal up to the given margin.
   */
  equals(other: WeightsContainer, margin = 0): boolean {
    if (this.#weights.size !== other.#weights.size) return false;

    return this.#weights.every((w1, i) => {
      const w2 = other.#weights.get(i);
      if (w2 === undefined || !sameShape(w1, w2)) return false;
      return w1.data.every((v, j) => Math.abs(v - w2.data[j]) <= margin);
    });
  }

  /**
   * Doesn't do anything, as weights are garbage collected.
   * Calls go away with the rest of the memory bookkeeping (Phase 0, step 4 of the Burn transition).
   */
  dispose(): void {}

  clone(): WeightsContainer {
    return new WeightsContainer(
      this.#weights.map(({ shape, data }) => ({ shape, data: data.slice() })),
    );
  }

  /**
   * Computes `this + sign * other` entry-wise.
   * Throws rather than broadcasting if the shapes differ.
   *
   * A sign rather than a callback per value keeps the loop about 10× faster.
   */
  private addScaled(other: WeightsContainer, sign: 1 | -1): WeightsContainer {
    if (this.#weights.size !== other.#weights.size)
      throw new Error(
        `weights count mismatch: got ${other.#weights.size}, expected ${this.#weights.size}`,
      );

    return new WeightsContainer(
      this.#weights.map((w1, i) => {
        const w2 = other.#weights.get(i);
        if (w2 === undefined || !sameShape(w1, w2))
          throw new Error(
            `shape mismatch at weight ${i}: got [${w2?.shape.join(", ")}], expected [${w1.shape.join(", ")}]`,
          );
        const [a, b] = [w1.data, w2.data];
        const ret = new Float32Array(a.length);
        for (let j = 0; j < ret.length; j++) ret[j] = a[j] + sign * b[j];
        return { shape: w1.shape, data: ret };
      }),
    );
  }

  /**
   * Sums the given containers entry-wise into a single new one, rounding to
   * float32 after each addition like successive `add`s would.
   *
   * Accumulates in place rather than allocating a container per operand,
   * which is about 3× faster when averaging large models.
   */
  static sum(operands: Iterable<WeightsContainer>): WeightsContainer {
    const [first, ...rest] = operands;
    if (first === undefined) throw new Error("no weights to sum");

    const sums = first.#weights.map(({ shape, data }) => ({
      shape,
      data: data.slice(),
    }));
    for (const operand of rest) {
      if (operand.#weights.size !== sums.size)
        throw new Error(
          `weights count mismatch: got ${operand.#weights.size}, expected ${sums.size}`,
        );
      sums.forEach((acc, i) => {
        const w = operand.#weights.get(i);
        if (w === undefined || !sameShape(acc, w))
          throw new Error(
            `shape mismatch at weight ${i}: got [${w?.shape.join(", ")}], expected [${acc.shape.join(", ")}]`,
          );
        const [sum, values] = [acc.data, w.data];
        for (let j = 0; j < sum.length; j++) sum[j] += values[j];
      });
    }

    return new WeightsContainer(sums);
  }

  /**
   * Instantiates a new weights container from the given weights or arrays of numbers.
   * @param weights The weights or number arrays
   * @returns The instantiated weights container
   */
  static of(...weights: WeightLike[]): WeightsContainer {
    return new this(weights);
  }
}
