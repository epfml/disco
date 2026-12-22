import { List } from "immutable";
import * as tf from "@tensorflow/tfjs";

import type { TensorLike } from "#weights/weights_container";
import { WeightsContainer } from "#weights/weights_container";

type WeightsLike = Iterable<TensorLike>;

function parseWeights(
  weights: Iterable<WeightsLike | WeightsContainer>,
): List<WeightsContainer> {
  const r = List(weights).map((w) =>
    w instanceof WeightsContainer ? w : new WeightsContainer(w),
  );
  const size = r.first()?.weights.length;

  if (size === undefined) {
    throw new Error("no weights to work with");
  }
  r.rest().forEach((w) => {
    const actual = w.weights.length;
    if (actual !== size) {
      throw new Error(
        `weights dimensions are different for some of the operands: expected ${size} but found ${actual}`,
      );
    }
  });

  return r;
}

/**
 * Folds the given iterable of weights with the binary operator, disposing each
 * intermediate result immediately.
 *
 * `tf.tidy` only frees the intermediates once the whole
 * fold is over, so the peak memory would grow with the number of operands.
 */
function reduce(
  weights: Iterable<WeightsLike | WeightsContainer>,
  fn: (a: tf.Tensor, b: tf.Tensor) => tf.Tensor,
): WeightsContainer {
  const ws = parseWeights(weights);

  const first = ws.first();
  if (first === undefined) throw new Error("no weights to work with");

  let acc = first.clone();
  try {
    for (const operand of ws.rest()) {
      const next = acc.mapWith(operand, fn);
      acc.dispose();
      acc = next;
    }
  } catch (e) {
    acc.dispose();
    throw e;
  }

  return acc;
}

/**
 * Sums the given iterable of weights entry-wise.
 * @param weights The list of weights to sum
 * @returns The summed weights
 */
export function sum(
  weights: Iterable<WeightsLike | WeightsContainer>,
): WeightsContainer {
  return reduce(weights, tf.add);
}

/**
 * Computes the successive entry-wise difference between the weights of the given iterable.
 * The operation is not commutative w.r.t. the iterable's ordering.
 */
export function diff(
  weights: Iterable<WeightsLike | WeightsContainer>,
): WeightsContainer {
  return reduce(weights, tf.sub);
}

/**
 * Averages the given iterable of weights entry-wise.
 * @param weights The list of weights to average
 * @returns The averaged weights
 */
export function avg(
  weights: Iterable<WeightsLike | WeightsContainer>,
): WeightsContainer {
  const ws = parseWeights(weights);
  const summed = reduce(ws, tf.add);

  try {
    return summed.map((weight) => weight.div(ws.size));
  } finally {
    summed.dispose();
  }
}

/**
 * Averages the weights based on the given coefficients.
 * @param weights The list of weights to average
 * @param coefficients How much each of the weights counts, in the same order.
 * They must be finite and non-negative, with a positive and finite total
 * @returns The averaged weights
 */
export function weightedAvg(
  weights: Iterable<WeightsLike | WeightsContainer>,
  coefficients: Iterable<number>,
): WeightsContainer {
  const ws = parseWeights(weights);
  const cs = List(coefficients);
  if (cs.size !== ws.size) {
    throw new Error(
      `expected ${ws.size} coefficients but found ${cs.size}, one is needed per weights`,
    );
  }

  // Check that all coefficients are finite and non-negative
  if (cs.some((c) => !Number.isFinite(c) || c < 0)) {
    throw new Error("coefficients must be finite and non-negative");
  }

  const total = cs.reduce((a, b) => a + b, 0);

  // Avoids:
  // 1. A zero total as it divides by 0 in the scaling
  // 2. A total that is not finite would lead to invalid scaling
  // (the sum of finite coefficients can become non-finite)
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error(
      `total of the coefficients must be positive and finite, got ${total}`,
    );
  }

  // Scale by the share of the total rather than by the raw coefficient,
  // as multiplying weights by large coefficients can lose float precision
  const scaled = ws.zip(cs).map(([w, c]) => w.map((t) => t.mul(c / total)));

  try {
    return sum(scaled);
  } finally {
    scaled.forEach((w) => w.dispose());
  }
}
