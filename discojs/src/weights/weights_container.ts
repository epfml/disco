import { List } from "immutable";
import * as tf from "@tensorflow/tfjs";

type Weights = tf.Tensor[];

export type TensorLike = tf.Tensor | ArrayLike<number>;

/**
 * Convenient wrapper object representing an immutable list of TF.js tensors.
 */
export class WeightsContainer {
  private readonly _weights: List<tf.Tensor>;

  /**
   * Constructs a weights container based on the given weights iterable.
   * The iterable's elements can either be regular TF.js tensors or number arrays.
   * @param weights The weights iterable to build the weights container from
   */
  constructor(weights: Iterable<TensorLike>) {
    this._weights = List(weights).map((w) =>
      w instanceof tf.Tensor ? w : tf.tensor(w),
    );
  }

  get weights(): Weights {
    return this._weights.toArray();
  }

  /**
   * Adds this weights container with another one. The addition is performed entry-wise.
   * The weights containers must be of the same shape.
   * @param other The other weights container
   * @returns A new subtracted weights container
   */
  add(other: WeightsContainer): WeightsContainer {
    return this.mapWith(other, tf.add);
  }

  /**
   * Subtracts another weights container from this one. The subtraction is performed entry-wise.
   * The weights containers must be of the same shape.
   * @param other The other weights container
   * @returns A new subtracted weights container
   */
  sub(other: WeightsContainer): WeightsContainer {
    return this.mapWith(other, tf.sub);
  }

  /**
   * Multiplies every weight by a factor.
   * @param factor A single factor for all weights, or one factor per weight
   * @returns A new multiplied weights container
   */
  mul(factor: number | readonly number[]): WeightsContainer {
    if (typeof factor === "number")
      return new WeightsContainer(this._weights.map((w) => w.mul(factor)));

    if (factor.length !== this._weights.size)
      throw new Error(
        `factors length mismatch: got ${factor.length}, expected ${this._weights.size}`,
      );
    return new WeightsContainer(this._weights.map((w, i) => w.mul(factor[i])));
  }

  /**
   * Computes the Frobenius norm of each weight.
   *
   * Reads the weights back synchronously so that aggregators stay synchronous.
   * It only blocks on the GPU until weights are stored as plain arrays
   * (Phase 0, step 3 of the Burn transition) and training runs in a worker in the browser.
   */
  norms(): number[] {
    if (this._weights.isEmpty()) return [];
    const squared = tf.tidy(() =>
      tf.stack(this._weights.map((w) => w.square().sum()).toArray()),
    );
    try {
      return Array.from(squared.dataSync(), Math.sqrt);
    } finally {
      squared.dispose();
    }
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
      this._weights.map((w, i) => {
        const data = values(w.size, i);
        if (data.length !== w.size)
          throw new Error(
            `values length mismatch: got ${data.length}, expected ${w.size}`,
          );
        return tf.tensor(data, w.shape);
      }),
    );
  }

  /**
   * Zips this weights container with another one and applies the given binary operator to the
   * coupled entries.
   * @param other The other weights container
   * @param fn The binary operator
   * @returns The mapping's result
   */
  mapWith(
    other: WeightsContainer,
    fn: (a: tf.Tensor, b: tf.Tensor) => tf.Tensor,
  ): WeightsContainer {
    return new WeightsContainer(
      this._weights.zip(other._weights).map(([w1, w2]) => {
        const mapped = fn(w1, w2 as tf.Tensor<tf.Rank>);
        // `fn` may return one of its inputs, in which case we clone it
        return mapped === w1 || mapped === w2 ? mapped.clone() : mapped;
      }),
    );
  }

  // The result never aliases the container's weights.
  map(fn: (t: tf.Tensor, i: number) => tf.Tensor): WeightsContainer;
  map(fn: (t: tf.Tensor) => tf.Tensor): WeightsContainer;
  map(
    fn:
      | ((t: tf.Tensor) => tf.Tensor)
      | ((t: tf.Tensor, i: number) => tf.Tensor),
  ): WeightsContainer {
    return new WeightsContainer(
      this._weights.map((t, i) => {
        const mapped = fn(t, i);
        // `fn` may return its input (e.g. `map((t) => t)`) in which case we clone it
        return mapped === t ? t.clone() : mapped;
      }),
    );
  }

  /**
   * Folds the weights with the given binary operator.
   * Intermediate accumulators are disposed, only the final one is kept.
   * The result never aliases the container's weights.
   */
  reduce(fn: (acc: tf.Tensor, t: tf.Tensor) => tf.Tensor): tf.Tensor {
    return tf.tidy(() => {
      const reduced = this._weights.reduce(fn);
      // a single weight is returned as is by `List.reduce`, and `fn` may return one of its inputs
      return this._weights.includes(reduced) ? reduced.clone() : reduced;
    });
  }

  /**
   * Access the TF.js tensor located at the given index.
   * @param index The tensor's index
   * @returns The tensor located at the index
   */
  get(index: number): tf.Tensor | undefined {
    return this._weights.get(index);
  }

  /**
   * Concatenates this weights container with another one.
   * @returns A new weights container holding clones of both containers' weights
   */
  concat(other: WeightsContainer): WeightsContainer {
    return new WeightsContainer(
      this._weights.concat(other._weights).map((t) => t.clone()),
    );
  }

  /**
   * Checks that both containers hold weights of the same shapes, entry-wise
   * equal up to the given margin.
   */
  async equals(other: WeightsContainer, margin = 0): Promise<boolean> {
    if (this._weights.size !== other._weights.size) return false;
    const pairs = this._weights.zip(other._weights) as List<
      [tf.Tensor, tf.Tensor]
    >;
    // otherwise sub would broadcast
    if (!pairs.every(([w1, w2]) => tf.util.arraysEqual(w1.shape, w2.shape)))
      return false;
    if (pairs.isEmpty()) return true;

    const allClose = tf.tidy(() =>
      tf
        .stack(
          pairs
            .map(([w1, w2]) => w1.sub(w2).abs().lessEqual(margin).all())
            .toArray(),
        )
        .all(),
    );
    try {
      return (await allClose.data())[0] === 1;
    } finally {
      allClose.dispose();
    }
  }

  dispose(): void {
    this._weights.forEach((w) => w.dispose());
  }

  clone(): WeightsContainer {
    return this.map((tensor) => tensor.clone());
  }

  /**
   * Instantiates a new weights container from the given tensors or arrays of numbers.
   * @param weights The tensors or number arrays
   * @returns The instantiated weights container
   */
  static of(...weights: TensorLike[]): WeightsContainer {
    return new this(weights);
  }
}
