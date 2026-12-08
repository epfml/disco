import { List } from "immutable";

import type { WeightLike } from "#weights/weights_container";
import { WeightsContainer } from "#weights/weights_container";

type WeightsLike = Iterable<WeightLike>;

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

/** Folds the given iterable of weights with the binary operator. */
function reduce(
  weights: Iterable<WeightsLike | WeightsContainer>,
  fn: (a: WeightsContainer, b: WeightsContainer) => WeightsContainer,
): WeightsContainer {
  const ws = parseWeights(weights);

  const first = ws.first();
  if (first === undefined) throw new Error("no weights to work with");

  return ws.rest().reduce(fn, first);
}

/**
 * Sums the given iterable of weights entry-wise.
 * @param weights The list of weights to sum
 * @returns The summed weights
 */
export function sum(
  weights: Iterable<WeightsLike | WeightsContainer>,
): WeightsContainer {
  return WeightsContainer.sum(parseWeights(weights));
}

/**
 * Computes the successive entry-wise difference between the weights of the given iterable.
 * The operation is not commutative w.r.t. the iterable's ordering.
 */
export function diff(
  weights: Iterable<WeightsLike | WeightsContainer>,
): WeightsContainer {
  return reduce(weights, (a, b) => a.sub(b));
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
  return sum(ws).mul(1 / ws.size);
}
