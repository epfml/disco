import * as tf from "@tensorflow/tfjs";
import { List, Range } from "immutable";
import { assert, describe, expect, it, vi } from "vitest";

import { MeanAggregator } from "#aggregator/index";
import { Client } from "#client/client";
import { Dataset } from "#dataset/index";
import { GPT, type Model, TFJS, Tokenizer } from "#models/index";
import type { Task } from "#task/index";
import { Disco } from "#training/disco";
import { FedProxHook } from "#training/fedprox_hook";
import type { HookContext } from "#training/hooks";
import { Trainer } from "#training/trainer";
import type { DataFormat, DataType } from "#types/index";
import * as async_iterator from "#utils/async_iterator";
import { WeightsContainer } from "#weights/index";

class FakeFederatedClient extends Client<"federated"> {
  sentValues: number[][] | undefined;

  constructor(task: Task<DataType, "federated">) {
    super(new URL("http://localhost"), task, new MeanAggregator());
  }

  override async onRoundBeginCommunication(): Promise<void> {
    return Promise.resolve();
  }

  override async onRoundEndCommunication(
    weights: WeightsContainer,
  ): Promise<WeightsContainer> {
    this.sentValues = await Promise.all(
      weights.weights.map(async (w) => [...(await w.data())]),
    );
    // Construct fresh zero tensors without calling WeightsContainer.clone() so
    // clone() spies measure only Trainer/hook/transform round-start snapshots.
    return new WeightsContainer(weights.weights.map((w) => tf.zerosLike(w)));
  }

  override finishRound(_weights: WeightsContainer): void {}
}

function l2DistanceFromArrays(a: number[][], b: number[][]): number {
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < a[i].length; j++) {
      const diff = a[i][j] - b[i][j];
      sumSq += diff * diff;
    }
  }
  return Math.sqrt(sumSq);
}

function createTabularFedTask(
  overrides: Partial<Task<"tabular", "federated">["trainingInformation"]> = {},
): Task<"tabular", "federated"> {
  return {
    id: "fedprox-tabular",
    dataType: "tabular",
    displayInformation: {
      title: "FedProx Tabular",
      summary: { preview: "preview", overview: "overview" },
    },
    trainingInformation: {
      scheme: "federated",
      aggregation: { strategy: "mean", params: { weightBySamples: false } },
      minNbOfParticipants: 1,
      epochs: 2,
      roundDuration: 2,
      validationSplit: 0,
      batchSize: 2,
      tensorBackend: "tfjs",
      inputColumns: ["x0", "x1"],
      outputColumn: "y",
      ...overrides,
    },
  };
}

function createTextFedTask(
  overrides: Partial<Task<"text", "federated">["trainingInformation"]> = {},
): Task<"text", "federated"> {
  return {
    id: "fedprox-gpt",
    dataType: "text",
    displayInformation: {
      title: "FedProx GPT",
      summary: { preview: "preview", overview: "overview" },
    },
    trainingInformation: {
      scheme: "federated",
      aggregation: { strategy: "mean", params: { weightBySamples: false } },
      minNbOfParticipants: 1,
      epochs: 1,
      roundDuration: 1,
      roundIterations: 2,
      validationSplit: 0,
      batchSize: 1,
      tensorBackend: "gpt",
      tokenizer: new Tokenizer("Xenova/gpt2", {} as never),
      contextLength: 8,
      ...overrides,
    },
  };
}

function createRoundSnapshotContext<D extends DataType>(
  model: TFJS<D & ("image" | "tabular")>,
): HookContext<D & ("image" | "tabular")> & Disposable {
  let startSnapshot: WeightsContainer | undefined;
  let trainableSnapshot: WeightsContainer | undefined;
  return {
    model,
    clientRound: 0,
    sessionRound: 0,
    getTotalClientRounds: () => Promise.resolve(1),
    batchCount: 0,
    roundStartWeights(): WeightsContainer {
      startSnapshot ??= model.weights.clone();
      return startSnapshot;
    },
    roundStartTrainableWeights(): WeightsContainer {
      if (trainableSnapshot === undefined) {
        const start = this.roundStartWeights();
        const mask = model.trainableMask;
        trainableSnapshot = new WeightsContainer(
          start.weights.filter((_, i) => mask[i]),
        );
      }
      return trainableSnapshot;
    },
    [Symbol.dispose](): void {
      trainableSnapshot = undefined;
      startSnapshot?.dispose();
      startSnapshot = undefined;
    },
  };
}

async function runAllRounds<D extends DataType>(
  trainer: Trainer<D, "federated">,
  dataset: Dataset<BatchedDatasetItem<D>>,
): Promise<void> {
  for await (const roundGen of trainer.train(dataset)) {
    const [epochs, roundLogs] = async_iterator.split(roundGen);
    for await (const epochGen of epochs) {
      for await (const _ of epochGen);
    }
    await roundLogs;
  }
}

type BatchedDatasetItem<D extends DataType> = List<DataFormat.ModelEncoded[D]>;

describe("FedProxHook", () => {
  it("validates positive finite mu and defaults to 0.01", () => {
    expect(new FedProxHook().mu).toBe(0.01);
    expect(new FedProxHook(0.25).mu).toBe(0.25);

    for (const invalid of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new FedProxHook(invalid)).toThrow(
        /FedProx mu must be a positive finite number/,
      );
    }
  });

  it("adds exact analytical proximal penalty and gradient mu * (w - w^(t)) without leaking tensors", async () => {
    const baseline = tf.memory().numTensors;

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
      optimizer: tf.train.sgd(0.1),
      loss: "meanSquaredError",
      metrics: ["accuracy"],
    });
    const model = new TFJS("tabular", raw);
    const hook = new FedProxHook<"tabular">(0.4);
    const ctx = createRoundSnapshotContext(model);

    try {
      hook.onRoundBegin(ctx);
      const stepBaseline = tf.memory().numTensors;

      // With w === w^(t), FedProx penalty is 0.
      const unchangedLoss = tf.tidy(() => {
        const base = tf.scalar(1.5);
        return hook.computeLoss(base, ctx);
      });
      try {
        expect((await unchangedLoss.data())[0]).toBeCloseTo(1.5, 6);
      } finally {
        unchangedLoss.dispose();
      }
      expect(tf.memory().numTensors).toBe(stepBaseline);

      // Shift kernel = [[1], [2]], bias = [-2] => ||d||^2 = 1 + 4 + 4 = 9.
      // Penalty = (mu / 2) * 9 = 0.2 * 9 = 1.8 => total = 1.5 + 1.8 = 3.3.
      const shifted = new WeightsContainer([
        tf.tensor2d([[1], [2]]),
        tf.tensor1d([-2]),
      ]);
      try {
        model.weights = shifted;
      } finally {
        shifted.dispose();
      }

      const shiftedLoss = tf.tidy(() => {
        const base = tf.scalar(1.5);
        return hook.computeLoss(base, ctx);
      });
      try {
        expect((await shiftedLoss.data())[0]).toBeCloseTo(3.3, 6);
      } finally {
        shiftedLoss.dispose();
      }
      expect(tf.memory().numTensors).toBe(stepBaseline);

      // Gradient wrt (w - w^(t)) must equal mu * d = [0.4 * 1, 0.4 * 2] and [-0.8].
      const trainableVars = raw.trainableWeights.map(
        (w) => w.read() as tf.Variable,
      );
      const { value, grads } = raw.optimizer.computeGradients(
        () => hook.computeLoss(tf.scalar(0), ctx),
        trainableVars,
      );
      try {
        const gradArrays = await Promise.all(
          trainableVars.map(async (v) => [...(await grads[v.name].data())]),
        );
        expect(gradArrays[0][0]).toBeCloseTo(0.4, 5);
        expect(gradArrays[0][1]).toBeCloseTo(0.8, 5);
        expect(gradArrays[1][0]).toBeCloseTo(-0.8, 5);
      } finally {
        value.dispose();
        tf.dispose(grads);
      }
      expect(tf.memory().numTensors).toBe(stepBaseline);
    } finally {
      ctx[Symbol.dispose]();
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("throws when trainable weight counts diverge from round-start snapshot", () => {
    const baseline = tf.memory().numTensors;
    const raw = tf.sequential({
      layers: [tf.layers.dense({ inputShape: [2], units: 1 })],
    });
    raw.compile({ optimizer: "sgd", loss: "meanSquaredError" });
    const model = new TFJS("tabular", raw);
    const hook = new FedProxHook<"tabular">(0.1);

    const mismatchedCtx: HookContext<"tabular"> = {
      model,
      clientRound: 0,
      sessionRound: 0,
      getTotalClientRounds: () => Promise.resolve(1),
      batchCount: 0,
      roundStartWeights: () => model.weights,
      roundStartTrainableWeights: () => new WeightsContainer([]),
    };

    try {
      const base = tf.scalar(0);
      try {
        expect(() => hook.computeLoss(base, mismatchedCtx)).toThrow(
          /FedProx weight count mismatch/,
        );
      } finally {
        base.dispose();
      }
    } finally {
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("excludes non-trainable BatchNormalization moving stats and frozen layers from penalty", async () => {
    const baseline = tf.memory().numTensors;

    const raw = tf.sequential({
      layers: [
        tf.layers.dense({
          inputShape: [2],
          units: 2,
          trainable: false,
          kernelInitializer: "ones",
          biasInitializer: "zeros",
        }),
        tf.layers.batchNormalization(),
        tf.layers.dense({
          units: 1,
          kernelInitializer: "ones",
          biasInitializer: "zeros",
        }),
      ],
    });
    raw.compile({
      optimizer: "sgd",
      loss: "meanSquaredError",
      metrics: ["accuracy"],
    });
    const model = new TFJS("tabular", raw);
    const hook = new FedProxHook<"tabular">(1.0);
    const ctx = createRoundSnapshotContext(model);

    try {
      hook.onRoundBegin(ctx);
      expect(model.trainableMask).toEqual([
        true,
        true,
        true,
        true,
        false,
        false,
        false,
        false,
      ]);

      // Shift ONLY non-trainable tensors (mask[i] === false) by +5.
      const shiftedOnlyNonTrainable = new WeightsContainer(
        model.weights.weights.map((w, i) =>
          model.trainableMask[i] ? w.clone() : w.add(5),
        ),
      );
      try {
        model.weights = shiftedOnlyNonTrainable;
      } finally {
        shiftedOnlyNonTrainable.dispose();
      }

      const stepBaseline = tf.memory().numTensors;
      const lossTensor = tf.tidy(() => hook.computeLoss(tf.scalar(2.0), ctx));
      try {
        expect((await lossTensor.data())[0]).toBeCloseTo(2.0, 6);
      } finally {
        lossTensor.dispose();
      }
      expect(tf.memory().numTensors).toBe(stepBaseline);
    } finally {
      ctx[Symbol.dispose]();
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("pulls local updates closer to round-start weights than standard training on TFJS and GPT", async () => {
    // 1. TFJS tabular model
    {
      const baseline = tf.memory().numTensors;
      const makeModel = () => {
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
          optimizer: tf.train.sgd(0.2),
          loss: "meanSquaredError",
          metrics: ["accuracy"],
        });
        return new TFJS("tabular", raw);
      };

      const mStd = makeModel();
      const mProx = makeModel();
      const dataset = new Dataset([
        List<[List<number>, number]>([
          [List([1, 2]), 5],
          [List([2, -1]), -1],
        ]),
      ]);

      const taskStd = createTabularFedTask();
      const taskProx = createTabularFedTask({
        training: { strategy: { name: "fedprox", params: { mu: 2.0 } } },
      });
      const clientStd = new FakeFederatedClient(taskStd);
      const clientProx = new FakeFederatedClient(taskProx);
      const trainerStd = new Trainer(taskStd, clientStd);
      const trainerProx = new Trainer(taskProx, clientProx);

      try {
        const initialArrays = await Promise.all(
          mStd.weights.weights.map(async (w) => [...(await w.data())]),
        );

        trainerStd.model = mStd;
        trainerProx.model = mProx;

        await runAllRounds(trainerStd, dataset);
        await runAllRounds(trainerProx, dataset);

        const sentStd = clientStd.sentValues;
        const sentProx = clientProx.sentValues;
        if (sentStd === undefined || sentProx === undefined)
          throw new Error("expected sent weights");

        const distStd = l2DistanceFromArrays(sentStd, initialArrays);
        const distProx = l2DistanceFromArrays(sentProx, initialArrays);

        expect(distProx).toBeGreaterThan(0);
        expect(distProx).toBeLessThan(distStd);
      } finally {
        trainerStd[Symbol.dispose]();
        trainerProx[Symbol.dispose]();
        expect(tf.memory().numTensors).toBe(baseline);
      }
    }

    // 2. GPT model
    {
      const baseline = tf.memory().numTensors;
      const gptOpts = {
        modelType: "gpt-nano" as const,
        lr: 0.01,
        weightDecay: 0,
        maxIter: 2,
        contextLength: 8,
        residDrop: 0,
        attnDrop: 0,
        embdDrop: 0,
      };
      const mStd = new GPT(gptOpts);
      const mProx = new GPT(gptOpts);
      const init = mStd.weights.clone();
      try {
        mProx.weights = init;
      } finally {
        init.dispose();
      }

      const tokens = List([1, 2, 3, 4, 5, 6, 7, 8]);
      const dataset = new Dataset([
        List<[List<number>, number]>([[tokens, 9]]),
        List<[List<number>, number]>([[tokens, 10]]),
      ]);

      const taskStd = createTextFedTask();
      const taskProx = createTextFedTask({
        training: { strategy: { name: "fedprox", params: { mu: 5.0 } } },
      });
      const clientStd = new FakeFederatedClient(taskStd);
      const clientProx = new FakeFederatedClient(taskProx);
      const trainerStd = new Trainer(taskStd, clientStd);
      const trainerProx = new Trainer(taskProx, clientProx);

      try {
        const initialArrays = await Promise.all(
          mStd.weights.weights.map(async (w) => [...(await w.data())]),
        );

        trainerStd.model = mStd;
        trainerProx.model = mProx;

        await runAllRounds(trainerStd, dataset);
        await runAllRounds(trainerProx, dataset);

        const sentStd = clientStd.sentValues;
        const sentProx = clientProx.sentValues;
        if (sentStd === undefined || sentProx === undefined)
          throw new Error("expected sent weights");

        const distStd = l2DistanceFromArrays(sentStd, initialArrays);
        const distProx = l2DistanceFromArrays(sentProx, initialArrays);

        expect(distProx).toBeGreaterThan(0);
        expect(distProx).toBeLessThan(distStd);
      } finally {
        trainerStd[Symbol.dispose]();
        trainerProx[Symbol.dispose]();
        expect(tf.memory().numTensors).toBe(baseline);
      }
    }
  });

  it("composes FedProxHook with DifferentialPrivacyTransform sharing one round-start clone and zero tensor leaks", async () => {
    const baseline = tf.memory().numTensors;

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
      optimizer: tf.train.sgd(0.1),
      loss: "meanSquaredError",
      metrics: ["accuracy"],
    });
    const model = new TFJS("tabular", raw);

    const task = createTabularFedTask({
      epochs: 1,
      roundDuration: 1,
      training: { strategy: { name: "fedprox", params: { mu: 0.5 } } },
      precommunication: {
        privacy: { clippingRadius: 1, epsilon: 1, delta: 1e-5 },
      },
    });
    const client = new FakeFederatedClient(task);
    const trainer = new Trainer(task, client);
    trainer.model = model;

    const dataset = new Dataset([
      List<[List<number>, number]>([[List([1, 2]), 1]]),
      List<[List<number>, number]>([[List([0, 1]), 0]]),
    ]);

    const cloneSpy = vi.spyOn(WeightsContainer.prototype, "clone");
    try {
      await runAllRounds(trainer, dataset);
      // FedProxHook (via roundStartTrainableWeights) and DifferentialPrivacyTransform
      // (via roundStartWeights) must share the single lazy round-start clone.
      expect(cloneSpy).toHaveBeenCalledTimes(1);
    } finally {
      cloneSpy.mockRestore();
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  function createDenseTabularTFJS(): TFJS<"tabular"> {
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
      optimizer: tf.train.sgd(0.1),
      loss: "meanSquaredError",
      metrics: ["accuracy"],
    });
    return new TFJS("tabular", raw);
  }

  it("disposes round-start snapshot when breaking after one batch of Disco.trainByBatch() with FedProx", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularFedTask({
      epochs: 2,
      roundDuration: 1,
      batchSize: 1,
      training: { strategy: { name: "fedprox", params: { mu: 0.1 } } },
    });

    class FakeTabularDiscoClient extends FakeFederatedClient {
      readonly #model = createDenseTabularTFJS();

      override async connect(): Promise<Model<DataType>> {
        return Promise.resolve(this.#model);
      }

      override async disconnect(): Promise<void> {
        return Promise.resolve();
      }
    }

    const client = new FakeTabularDiscoClient(task);
    const afterModel = tf.memory().numTensors;
    const disco = new Disco(task, client, {});
    const rawDataset = new Dataset<DataFormat.Raw["tabular"]>([
      { x0: "1", x1: "2", y: "1" },
      { x0: "2", x1: "0", y: "0" },
    ]);

    try {
      for await (const _ of disco.trainByBatch(rawDataset)) {
        // FedProx holds the lazy round-start snapshot while the round is open.
        expect(tf.memory().numTensors).toBeGreaterThan(afterModel);
        break;
      }
      // Breaking out mid-round must close the active round and release the snapshot.
      expect(tf.memory().numTensors).toBe(afterModel);
    } finally {
      await disco.close();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("does not scan the full dataset before yielding round 0 in roundIterations mode with FedProx", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularFedTask({
      epochs: 1,
      roundDuration: 1,
      roundIterations: 2,
      training: { strategy: { name: "fedprox", params: { mu: 0.1 } } },
    });

    let readCount = 0;
    const batches = Range(0, 10)
      .map(() => List<[List<number>, number]>([[List([1, 2]), 1]]))
      .toArray();
    const dataset = new Dataset(async function* () {
      for (const batch of batches) {
        readCount++;
        yield await Promise.resolve(batch);
      }
    });

    const client = new FakeFederatedClient(task);
    const trainer = new Trainer(task, client);
    trainer.model = createDenseTabularTFJS();

    const trainIter = trainer.train(dataset);
    try {
      const firstRound = await trainIter.next();
      assert(!firstRound.done);
      // Only 1 batch is peeked before yielding round 0; FedProx must not scan dataset.size().
      expect(readCount).toBe(1);
    } finally {
      await trainIter.return();
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });
});
