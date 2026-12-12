import { List } from "immutable";
import * as tf from "@tensorflow/tfjs";
import { describe, expect, it, vi } from "vitest";

import type { Batched, Dataset } from "#dataset/index";
import type { BatchLogs } from "#models/index";
import { EpochLogs, Model } from "#models/index";
import * as privacy from "#root/privacy";
import { DifferentialPrivacyTransform } from "#training/differential_privacy_transform";
import type { HookContext } from "#training/hooks";
import type { DataFormat } from "#types/index";
import { WeightsContainer } from "#weights/index";

class StubModel extends Model<"tabular"> {
  readonly datatype = "tabular" as const;
  readonly #weights: WeightsContainer;

  constructor(weights: WeightsContainer) {
    super();
    this.#weights = weights;
  }

  override get weights(): WeightsContainer {
    return this.#weights;
  }

  override set weights(_ws: WeightsContainer) {}

  override async *train(
    _trainingDataset: Dataset<Batched<DataFormat.ModelEncoded["tabular"]>>,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    return Promise.resolve(new EpochLogs([], 0));
  }

  override evaluate() {
    return Promise.resolve({ accuracy: 1, loss: 0 });
  }

  override predict() {
    return Promise.resolve(List([0]));
  }

  override dispose(): void {}
}

function createContext(
  roundStartWeights: WeightsContainer,
  totalClientRounds: number,
  clientRound = 0,
): HookContext<"tabular"> {
  return {
    model: new StubModel(roundStartWeights),
    clientRound,
    sessionRound: clientRound,
    getTotalClientRounds: () => Promise.resolve(totalClientRounds),
    batchCount: 0,
    roundStartWeights: () => roundStartWeights,
    roundStartTrainableWeights: () => roundStartWeights,
  };
}

async function readWeights(ws: WeightsContainer): Promise<number[][]> {
  return (await Promise.all(ws.weights.map((w) => w.data()))).map((arr) => [
    ...arr,
  ]);
}

describe("DifferentialPrivacyTransform", () => {
  it("adds noise around roundStartWeights without mutating inputs or leaking tensors", async () => {
    const baseline = tf.memory().numTensors;

    const start = WeightsContainer.of([10, 20], [5]);
    const trained = WeightsContainer.of([11, 22], [8]);
    const transform = new DifferentialPrivacyTransform<"tabular">({
      clippingRadius: 100,
      epsilon: 1,
      delta: 1e-5,
    });

    const perturbed = await transform.onBeforeCommunication(
      trained,
      createContext(start, 2),
    );

    expect(perturbed).not.toBe(trained);
    expect(perturbed).not.toBe(start);
    expect(
      [...start.weights, ...trained.weights].every((w) => !w.isDisposed),
    ).toBe(true);
    expect(await readWeights(start)).toEqual([[10, 20], [5]]);
    expect(await readWeights(trained)).toEqual([[11, 22], [8]]);

    const values = await readWeights(perturbed);
    expect(values).toHaveLength(2);
    expect(values.flat().every(Number.isFinite)).toBe(true);
    expect(values).not.toEqual([[11, 22], [8]]);

    start.dispose();
    trained.dispose();
    perturbed.dispose();
    expect(tf.memory().numTensors).toBe(baseline);
  });

  it("clips large updates to clippingRadius using the conservative per-round budget", async () => {
    const baseline = tf.memory().numTensors;

    const start = WeightsContainer.of([0, 0]);
    const trained = WeightsContainer.of([3, 4]); // update norm is 5, clipped to 1 -> [0.6, 0.8]
    const transform = new DifferentialPrivacyTransform<"tabular">({
      clippingRadius: 1,
      epsilon: 1e6,
      delta: 1e-5,
    });

    const perturbed = await transform.onBeforeCommunication(
      trained,
      createContext(start, 1),
    );
    const values = await readWeights(perturbed);
    expect(values[0][0]).toBeCloseTo(0.6, 2);
    expect(values[0][1]).toBeCloseTo(0.8, 2);

    start.dispose();
    trained.dispose();
    perturbed.dispose();
    expect(tf.memory().numTensors).toBe(baseline);
  });

  it("divides privacy budget across rounds and tracks moving-average clipping radii", async () => {
    const baseline = tf.memory().numTensors;
    const spy = vi.spyOn(privacy, "addOptimalNoise");
    try {
      const transform = new DifferentialPrivacyTransform<"tabular">({
        clippingRadius: 10,
        epsilon: 4,
        delta: 2e-4,
      });

      const start0 = WeightsContainer.of([0, 0]);
      const trained0 = WeightsContainer.of([2, 0]); // norm = 2
      const out0 = await transform.onBeforeCommunication(
        trained0,
        createContext(start0, 2, 0),
      );
      expect(spy).toHaveBeenLastCalledWith(
        expect.any(WeightsContainer),
        2,
        1e-4,
        [2],
      );

      const start1 = WeightsContainer.of([0, 0]);
      const trained1 = WeightsContainer.of([0, 4]); // norm = 4 -> window avg = 3
      const out1 = await transform.onBeforeCommunication(
        trained1,
        createContext(start1, 2, 1),
      );
      expect(spy).toHaveBeenLastCalledWith(
        expect.any(WeightsContainer),
        2,
        1e-4,
        [3],
      );

      start0.dispose();
      trained0.dispose();
      out0.dispose();
      start1.dispose();
      trained1.dispose();
      out1.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects non-finite or non-positive totalClientRounds without leaking tensors", async () => {
    const baseline = tf.memory().numTensors;
    const start = WeightsContainer.of([1, 2]);
    const trained = WeightsContainer.of([2, 4]);
    const transform = new DifferentialPrivacyTransform<"tabular">({
      clippingRadius: 1,
      epsilon: 1,
      delta: 1e-5,
    });

    await expect(
      transform.onBeforeCommunication(trained, createContext(start, 0)),
    ).rejects.toThrow("totalClientRounds");
    await expect(
      transform.onBeforeCommunication(
        trained,
        createContext(start, Number.POSITIVE_INFINITY),
      ),
    ).rejects.toThrow("totalClientRounds");

    start.dispose();
    trained.dispose();
    expect(tf.memory().numTensors).toBe(baseline);
  });
});
