import { List } from "immutable";
import * as tf from "@tensorflow/tfjs";
import { describe, expect, it } from "vitest";

import { Dataset, Image as DiscoImage } from "#dataset/index";
import { model as createLUSModel } from "#models/implementations/LUSClassifierModel";
import type { HookContext, TrainingHook } from "#models/model";
import { TFJS } from "#models/tfjs";
import type { NormalizedImage } from "#processing/image";
import { normalize } from "#processing/image";
import * as async_iterator from "#utils/async_iterator";
import { WeightsContainer } from "#weights/index";

function createTabularDataset(
  batches: number[][][],
): Dataset<List<[List<number>, number]>> {
  return new Dataset(
    batches.map((batch) =>
      List(
        batch.map(
          ([x0, x1, y]) => [List([x0, x1]), y] as [List<number>, number],
        ),
      ),
    ),
  );
}

function createContext<D extends "image" | "tabular">(
  model: TFJS<D>,
  totalClientRounds = 1,
): HookContext<D> {
  return {
    model,
    clientRound: 0,
    sessionRound: 0,
    getTotalClientRounds: () => Promise.resolve(totalClientRounds),
    epoch: 0,
    batchCount: 0,
    roundStartWeights: () => model.weights,
    roundStartTrainableWeights: () => model.trainableWeights,
  };
}

describe("TFJS", () => {
  it("matches LayersModel.fit() loss, binaryAccuracy, and weights on LUSClassifierModel", async () => {
    const baseline = tf.memory().numTensors;

    const ref = createLUSModel() as TFJS<"image">;
    const sut = createLUSModel() as TFJS<"image">;
    const init = ref.weights.clone();
    try {
      sut.weights = init;
    } finally {
      init.dispose();
    }

    const imgA = normalize(
      new DiscoImage(new Uint8Array(100 * 100 * 3).fill(255), 100, 100, 3),
    );
    const imgB = normalize(
      new DiscoImage(new Uint8Array(100 * 100 * 3).fill(0), 100, 100, 3),
    );
    const dataset = new Dataset([
      List<[NormalizedImage<3>, number]>([
        [imgA, 0],
        [imgB, 1],
      ]),
    ]);

    const xs = tf.tidy(() =>
      tf.stack([
        tf.tensor3d(imgA.data, [100, 100, 3], "float32"),
        tf.tensor3d(imgB.data, [100, 100, 3], "float32"),
      ]),
    );
    const ys = tf.tidy(() =>
      tf.stack([
        tf.oneHot(0, 2, 1, 0, "int32"),
        tf.oneHot(1, 2, 1, 0, "int32"),
      ]),
    );

    try {
      const { history } = await ref.extract().fit(xs, ys, {
        epochs: 1,
        verbose: 0,
      });
      const [_, epochLogs] = await async_iterator.gather(sut.train(dataset));

      expect(epochLogs.training.loss).toBeCloseTo(Number(history.loss[0]), 5);
      expect(epochLogs.training.accuracy).toBeCloseTo(
        Number(history.acc[0]),
        5,
      );
      expect(await ref.weights.equals(sut.weights, 1e-5)).toBe(true);
    } finally {
      xs.dispose();
      ys.dispose();
      ref.dispose();
      sut.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("exposes trainableMask/trainableWeights excluding BatchNorm stats and frozen layers", () => {
    const baseline = tf.memory().numTensors;

    const frozenDense = tf.layers.dense({
      inputShape: [2],
      units: 3,
      trainable: false,
      kernelInitializer: "ones",
      biasInitializer: "zeros",
    });
    const raw = tf.sequential({
      layers: [
        frozenDense,
        tf.layers.batchNormalization(),
        tf.layers.dense({ units: 2, activation: "softmax" }),
      ],
    });
    raw.compile({
      optimizer: "adam",
      loss: "categoricalCrossentropy",
      metrics: ["accuracy"],
    });

    const model = new TFJS("tabular", raw);

    try {
      // LayersModel.weights places trainable weights first, followed by non-trainable
      // (frozen layer weights and BatchNormalization moving_mean/moving_variance).
      expect(model.trainableMask).toEqual([
        true, // BN gamma
        true, // BN beta
        true, // head kernel
        true, // head bias
        false, // frozenDense kernel
        false, // frozenDense bias
        false, // BN moving_mean
        false, // BN moving_variance
      ]);
      expect(model.trainableWeights.weights).toEqual(
        model.weights.weights.slice(0, 4),
      );
      expect(model.weights.weights).toHaveLength(8);
    } finally {
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("runs BatchNorm with training=true and passes hooks through computeLoss without leaking", async () => {
    const baseline = tf.memory().numTensors;

    const raw = tf.sequential({
      layers: [
        tf.layers.batchNormalization({ inputShape: [2] }),
        tf.layers.dense({
          units: 1,
          activation: "sigmoid",
          kernelInitializer: "ones",
          biasInitializer: "zeros",
        }),
      ],
    });
    raw.compile({
      optimizer: tf.train.adam(0.05),
      loss: "binaryCrossentropy",
      metrics: ["accuracy"],
    });
    const model = new TFJS("tabular", raw);
    const dataset = createTabularDataset([
      [
        [2, 4, 1],
        [6, 8, 1],
      ],
      [
        [3, 5, 1],
        [7, 9, 0],
      ],
    ]);

    try {
      // Warm up 1 round so Adam allocates lazy first/second moment accumulators.
      await async_iterator.gather(model.train(dataset));
      const stepBaseline = tf.memory().numTensors;

      const movingMeanIdx = raw.weights.findIndex((w) =>
        w.name.includes("moving_mean"),
      );
      const meanBefore = [
        ...(await model.weights.weights[movingMeanIdx].data()),
      ];

      const events: Array<{
        stage: string;
        batch?: number;
        batchCount: number;
      }> = [];
      let lossHookCount = 0;

      const hook: TrainingHook<"tabular"> = {
        onBatchBegin: (ctx) => {
          events.push({
            stage: "onBatchBegin",
            batch: ctx.batch,
            batchCount: ctx.batchCount,
          });
        },
        computeLoss: (baseLoss) =>
          tf.tidy(() => {
            lossHookCount++;
            const penalty = tf.addN(
              model.trainableWeights.weights.map((w) => w.square().sum()),
            );
            return baseLoss.add(penalty.mul(0.5)).asScalar();
          }),
        onBatchEnd: (_logs, ctx) => {
          events.push({
            stage: "onBatchEnd",
            batch: ctx.batch,
            batchCount: ctx.batchCount,
          });
        },
      };

      const ctx = createContext(model);
      await async_iterator.gather(
        model.train(dataset, undefined, { hooks: [hook], hookContext: ctx }),
      );
      expect(tf.memory().numTensors).toBe(stepBaseline);
      expect(lossHookCount).toBe(2);
      expect(events).toEqual([
        { stage: "onBatchBegin", batch: 0, batchCount: 0 },
        { stage: "onBatchEnd", batch: 0, batchCount: 1 },
        { stage: "onBatchBegin", batch: 1, batchCount: 1 },
        { stage: "onBatchEnd", batch: 1, batchCount: 2 },
      ]);

      const meanAfter = [
        ...(await model.weights.weights[movingMeanIdx].data()),
      ];
      expect(meanAfter).not.toEqual(meanBefore);

      // Verify zero tensor leaks when a computeLoss hook throws mid-chain.
      const failingHook: TrainingHook<"tabular"> = {
        computeLoss: (baseLoss) => baseLoss.mul(2).asScalar(),
      };
      const throwingHook: TrainingHook<"tabular"> = {
        computeLoss: () => {
          throw new Error("loss hook boom");
        },
      };
      await expect(
        async_iterator.gather(
          model.train(dataset, undefined, {
            hooks: [failingHook, throwingHook],
            hookContext: ctx,
          }),
        ),
      ).rejects.toThrow("loss hook boom");
      expect(tf.memory().numTensors).toBe(stepBaseline);
    } finally {
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("preserves clean serialize()/deserialize() and uncontaminated evaluate() after hooked training", async () => {
    const baseline = tf.memory().numTensors;

    const raw = tf.sequential({
      layers: [
        tf.layers.dense({ inputShape: [2], units: 1, activation: "sigmoid" }),
      ],
    });
    raw.compile({
      optimizer: "sgd",
      loss: "binaryCrossentropy",
      metrics: ["accuracy"],
    });
    const model = new TFJS("tabular", raw);
    const dataset = createTabularDataset([
      [
        [1, 2, 1],
        [0, -1, 0],
      ],
    ]);

    const hugePenaltyHook: TrainingHook<"tabular"> = {
      computeLoss: (baseLoss) => baseLoss.add(1000).asScalar(),
    };

    let restored: TFJS<"tabular"> | undefined;
    try {
      const beforeTrain = tf.memory().numTensors;
      await async_iterator.gather(
        model.train(dataset, undefined, {
          hooks: [hugePenaltyHook],
          hookContext: createContext(model),
        }),
      );
      expect(tf.memory().numTensors).toBe(beforeTrain);

      const serialized = await model.serialize();
      const afterSerialize = tf.memory().numTensors;
      restored = await TFJS.deserialize(serialized);
      expect(await restored.weights.equals(model.weights, 1e-6)).toBe(true);

      const valMetrics = await restored.evaluate(dataset);
      // Validation loss must reflect the pure model loss, not the +1000 training regularizer.
      expect(valMetrics.loss).toBeLessThan(10);

      restored.dispose();
      restored = undefined;
      expect(tf.memory().numTensors).toBe(afterSerialize);
    } finally {
      restored?.dispose();
      model.dispose();
    }
    // TFJS model.save(..., { includeOptimizer: true }) creates 1 internal scalar when saving SGD.
    expect(tf.memory().numTensors).toBeLessThanOrEqual(baseline + 1);
  });

  it("updates learning rate in place without resetting Adam moments on SGD and Adam", async () => {
    const baseline = tf.memory().numTensors;

    // 1. Adam: preserves optimizer instance and moment slots while changing step scale
    {
      const raw = tf.sequential({
        layers: [
          tf.layers.dense({
            inputShape: [2],
            units: 1,
            kernelInitializer: "ones",
            biasInitializer: "zeros",
          }),
        ],
      });
      raw.compile({
        optimizer: tf.train.adam(0.01),
        loss: "meanSquaredError",
        metrics: ["accuracy"],
      });
      const model = new TFJS("tabular", raw);
      const dataset = createTabularDataset([[[1, 1, 10]]]);

      const optRef = raw.optimizer;
      await async_iterator.gather(model.train(dataset));
      const stepBaseline = tf.memory().numTensors;

      let wAfterStep1: WeightsContainer | undefined;
      let wAfterStep2: WeightsContainer | undefined;
      let smallDiff: WeightsContainer | undefined;
      let largeDiff: WeightsContainer | undefined;
      try {
        wAfterStep1 = WeightsContainer.of(
          ...model.weights.weights.map((w) => w.clone()),
        );
        await async_iterator.gather(model.train(dataset));
        smallDiff = model.weights.sub(wAfterStep1);
        const smallDelta = [...(await smallDiff.weights[0].data())];
        smallDiff.dispose();
        smallDiff = undefined;
        wAfterStep1.dispose();
        wAfterStep1 = undefined;
        expect(tf.memory().numTensors).toBe(stepBaseline);

        wAfterStep2 = WeightsContainer.of(
          ...model.weights.weights.map((w) => w.clone()),
        );
        const beforeLR = tf.memory().numTensors;
        model.setLearningRate(0.1);
        expect(raw.optimizer).toBe(optRef);
        expect(tf.memory().numTensors).toBe(beforeLR);

        await async_iterator.gather(model.train(dataset));
        expect(tf.memory().numTensors).toBe(beforeLR);
        largeDiff = model.weights.sub(wAfterStep2);
        const largeDelta = [...(await largeDiff.weights[0].data())];
        largeDiff.dispose();
        largeDiff = undefined;
        wAfterStep2.dispose();
        wAfterStep2 = undefined;
        expect(tf.memory().numTensors).toBe(stepBaseline);

        expect(Math.abs(largeDelta[0])).toBeGreaterThan(
          Math.abs(smallDelta[0]) * 5,
        );
      } finally {
        smallDiff?.dispose();
        largeDiff?.dispose();
        wAfterStep1?.dispose();
        wAfterStep2?.dispose();
        model.dispose();
        expect(tf.memory().numTensors).toBe(baseline);
      }
    }

    // 2. SGD: updates step size without leaking old scalar `c`
    {
      const raw = tf.sequential({
        layers: [
          tf.layers.dense({
            inputShape: [2],
            units: 1,
            kernelInitializer: "zeros",
            biasInitializer: "zeros",
          }),
        ],
      });
      raw.compile({
        optimizer: tf.train.sgd(0.01),
        loss: "meanSquaredError",
        metrics: ["accuracy"],
      });
      const model = new TFJS("tabular", raw);
      const dataset = createTabularDataset([[[1, 1, 1]]]);

      const stepBaseline = tf.memory().numTensors;
      model.setLearningRate(0.2);
      expect(tf.memory().numTensors).toBe(stepBaseline);
      await async_iterator.gather(model.train(dataset));
      expect(tf.memory().numTensors).toBe(stepBaseline);

      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("stops after maxBatches without over-pulling from the dataset iterator", async () => {
    const baseline = tf.memory().numTensors;
    const raw = tf.sequential({
      layers: [
        tf.layers.dense({ inputShape: [2], units: 1, activation: "sigmoid" }),
      ],
    });
    raw.compile({
      optimizer: "sgd",
      loss: "binaryCrossentropy",
      metrics: ["accuracy"],
    });
    const model = new TFJS("tabular", raw);

    let pulled = 0;
    const dataset = new Dataset<List<[List<number>, number]>>(function* () {
      for (let i = 0; i < 5; i++) {
        pulled++;
        yield List([[List([1, 2]), 1]]);
      }
    });

    try {
      const [batches] = await async_iterator.gather(
        model.train(dataset, undefined, { maxBatches: 2 }),
      );
      expect(batches.size).toBe(2);
      expect(pulled).toBe(2);
    } finally {
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });
});
