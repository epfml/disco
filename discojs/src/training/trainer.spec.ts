import * as tf from "@tensorflow/tfjs";
import { List, Range } from "immutable";
import { assert, describe, expect, it, vi } from "vitest";

import { MeanAggregator } from "#aggregator/index";
import { Client } from "#client/client";
import { Dataset } from "#dataset/index";
import type { Batched } from "#dataset/index";
import type { BatchLogs, TrainOptions } from "#models/index";
import { EpochLogs, Model, TFJS, Tokenizer } from "#models/index";
import type { Task } from "#task/index";
import { Disco } from "#training/disco";
import type {
  CommunicationTransform,
  HookContext,
  TrainingHook,
} from "#training/hooks";
import { Trainer } from "#training/trainer";
import type { DataFormat, DataType } from "#types/index";
import * as async_iterator from "#utils/async_iterator";
import { WeightsContainer } from "#weights/index";

class FakeModel<D extends "tabular" | "text"> extends Model<D> {
  readonly #vars: tf.Variable[];
  readonly #trainableMask?: readonly boolean[];

  constructor(
    readonly datatype: D,
    initialValues: number[] | number[][],
    private readonly deltaPerBatch = 1,
    trainableMask?: readonly boolean[],
  ) {
    super();
    const groups = Array.isArray(initialValues[0])
      ? (initialValues as number[][])
      : [initialValues as number[]];
    this.#vars = groups.map((values) =>
      tf.tidy(() => tf.variable(tf.tensor1d(values))),
    );
    this.#trainableMask = trainableMask;
  }

  override get weights(): WeightsContainer {
    return new WeightsContainer(this.#vars);
  }

  override set weights(weights: WeightsContainer) {
    weights.weights.forEach((tensor, i) => {
      this.#vars[i].assign(tensor);
    });
  }

  override get trainableMask(): readonly boolean[] {
    return this.#trainableMask ?? super.trainableMask;
  }

  override async *train(
    dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    options?: TrainOptions<D>,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    const maxBatchCount = options?.maxBatches ?? Infinity;
    const entry: BatchLogs = {
      loss: 0.5,
      accuracy: 1,
      memoryUsage: 0,
      nbSamples: 1,
    };
    const logs: BatchLogs[] = [];
    const iterator = dataset[Symbol.asyncIterator]();
    try {
      for (let i = 0; i < maxBatchCount; i++) {
        if ((await iterator.next()).done === true) break;
        tf.tidy(() => {
          for (const v of this.#vars) {
            v.assign(v.add(this.deltaPerBatch));
          }
        });
        logs.push(entry);
        yield entry;
      }
    } finally {
      await iterator.return?.();
    }

    const validation =
      validationDataset === undefined ? undefined : await this.evaluate();
    return new EpochLogs(logs, 1, validation);
  }

  override evaluate() {
    return Promise.resolve({ accuracy: 1, loss: 0 });
  }

  override predict(): Promise<Batched<DataFormat.ModelEncoded[D][1]>> {
    throw new Error("Prediction is outside the trainer fixture");
  }

  override dispose(): void {
    this.#vars.forEach((v) => v.dispose());
  }
}

class FakeFederatedClient extends Client<"federated"> {
  readonly events: string[] = [];
  readonly receivedFromClient: number[][][] = [];
  readonly finishRoundSnapshots: number[][][] = [];
  nextAggregatedValues?: number[][];
  onRoundEndHook?: () => void;

  constructor(task: Task<DataType, "federated">) {
    super(new URL("http://localhost"), task, new MeanAggregator());
  }

  override async onRoundBeginCommunication(): Promise<void> {
    this.events.push("client.onRoundBeginCommunication");
    return Promise.resolve();
  }

  override async onRoundEndCommunication(
    weights: WeightsContainer,
  ): Promise<WeightsContainer> {
    this.events.push("client.onRoundEndCommunication");
    this.receivedFromClient.push(
      await Promise.all(
        weights.weights.map(async (w) => [...(await w.data())]),
      ),
    );
    this.onRoundEndHook?.();

    if (this.nextAggregatedValues !== undefined) {
      return WeightsContainer.of(...this.nextAggregatedValues);
    }
    return weights.clone();
  }

  override finishRound(weights: WeightsContainer): void {
    this.events.push("client.finishRound");
    this.finishRoundSnapshots.push(
      weights.weights.map((w) => [...w.dataSync()]),
    );
  }
}

function createTabularTask(
  overrides: Partial<Task<"tabular", "federated">["trainingInformation"]> = {},
): Task<"tabular", "federated"> {
  return {
    id: "fake-tabular",
    dataType: "tabular",
    displayInformation: {
      title: "Fake Tabular",
      summary: { preview: "preview", overview: "overview" },
    },
    trainingInformation: {
      scheme: "federated",
      aggregation: { strategy: "mean", params: { weightBySamples: false } },
      minNbOfParticipants: 1,
      epochs: 2,
      roundDuration: 1,
      validationSplit: 0,
      batchSize: 1,
      tensorBackend: "tfjs",
      inputColumns: ["x"],
      outputColumn: "y",
      ...overrides,
    },
  };
}

function createTextTask(
  overrides: Partial<Task<"text", "federated">["trainingInformation"]> = {},
): Task<"text", "federated"> {
  return {
    id: "fake-gpt",
    dataType: "text",
    displayInformation: {
      title: "Fake GPT",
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
      contextLength: 4,
      tensorBackend: "gpt",
      // These tests give the trainer batches that are already tokenized.
      tokenizer: new Tokenizer("Xenova/gpt2", {} as never),
      ...overrides,
    },
  };
}

function createTextBatches(count: number) {
  const batch = List<[List<number>, number]>([[List([1, 2]), 3]]);
  return Range(0, count).map(() => batch);
}

function createTabularDataset(
  numBatches = 2,
): Dataset<Batched<DataFormat.ModelEncoded["tabular"]>> {
  const batches = Range(0, numBatches)
    .map(() => List<[List<number>, number]>([[List([1]), 1]]))
    .toArray();
  return new Dataset(batches);
}

async function runAllRounds<D extends DataType>(
  trainer: Trainer<D, "federated">,
  dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
) {
  const logs = [];
  for await (const roundGen of trainer.train(dataset)) {
    const [epochs, roundLogsPromise] = async_iterator.split(roundGen);
    for await (const epochGen of epochs) {
      for await (const _ of epochGen);
    }
    logs.push(await roundLogsPromise);
  }
  return logs;
}

describe("Trainer", () => {
  it("invokes hooks and transforms in lifecycle order with accurate context metadata", async () => {
    const modelBaseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 4, roundDuration: 2 });
    const client = new FakeFederatedClient(task);
    client.aggregator.setRound(10);
    client.onRoundEndHook = () => client.aggregator.setRound(11);

    const events = client.events;
    const contexts: Array<{
      clientRound: number;
      sessionRound: number;
      totalClientRounds: number;
      epoch?: number;
      batchCount: number;
    }> = [];
    const record = async (stage: string, ctx: HookContext<"tabular">) => {
      events.push(stage);
      contexts.push({
        clientRound: ctx.clientRound,
        sessionRound: ctx.sessionRound,
        totalClientRounds: await ctx.getTotalClientRounds(),
        epoch: ctx.epoch,
        batchCount: ctx.batchCount,
      });
    };

    const hook: TrainingHook<"tabular"> = {
      onRoundBegin: (ctx) => record("hook.onRoundBegin", ctx),
      onEpochBegin: (ctx) => record("hook.onEpochBegin", ctx),
      onEpochEnd: (_logs, ctx) => record("hook.onEpochEnd", ctx),
      onRoundEnd: (ctx) => record("hook.onRoundEnd", ctx),
    };
    const transform: CommunicationTransform<"tabular"> = {
      onBeforeCommunication: async (w, ctx) => {
        await record("transform.onBeforeCommunication", ctx);
        return w;
      },
      onAfterAggregation: async (w, ctx) => {
        await record("transform.onAfterAggregation", ctx);
        return w;
      },
    };

    const trainer = new Trainer(task, client, {
      trainingHooks: [hook],
      communicationTransforms: [transform],
    });
    trainer.model = new FakeModel("tabular", [0, 0]);

    const roundBaseline = tf.memory().numTensors;
    try {
      const roundLogs = await runAllRounds(trainer, createTabularDataset(3));
      expect(roundLogs).toHaveLength(2);
      expect(tf.memory().numTensors).toBe(roundBaseline);

      const perRoundEvents = [
        "client.onRoundBeginCommunication",
        "hook.onRoundBegin",
        "hook.onEpochBegin",
        "hook.onEpochEnd",
        "hook.onEpochBegin",
        "hook.onEpochEnd",
        "transform.onBeforeCommunication",
        "client.onRoundEndCommunication",
        "transform.onAfterAggregation",
        "client.finishRound",
        "hook.onRoundEnd",
      ];
      expect(events).toEqual([...perRoundEvents, ...perRoundEvents]);

      for (const clientRound of [0, 1]) {
        const round = contexts.filter((ctx) => ctx.clientRound === clientRound);
        expect(round.map((ctx) => ctx.sessionRound)).toEqual(
          Array(8).fill(10 + clientRound),
        );
        expect(round.map((ctx) => ctx.totalClientRounds)).toEqual(
          Array(8).fill(2),
        );
        expect(
          round.map(({ epoch, batchCount }) => [epoch, batchCount]),
        ).toEqual([
          [undefined, 0], // round begin
          [0, 0], // epoch 0 begin
          [0, 3], // epoch 0 end
          [1, 3], // epoch 1 begin
          [1, 6], // epoch 1 end
          [undefined, 6], // before communication
          [undefined, 6], // after aggregation
          [undefined, 6], // round end
        ]);
      }
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(modelBaseline);
    }
  });

  it("lazily clones roundStartWeights at most once per round and locks after onRoundBegin", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 1, roundDuration: 1 });
    const cloneSpy = vi.spyOn(WeightsContainer.prototype, "clone");

    try {
      // Zero clones when neither hooks nor transforms request a snapshot.
      const client0 = new FakeFederatedClient(task);
      const trainer0 = new Trainer(task, client0);
      trainer0.model = new FakeModel("tabular", [5, 6], 2);
      await runAllRounds(trainer0, createTabularDataset(1));
      // FakeFederatedClient.onRoundEndCommunication clones once on its own; roundStartWeights must not.
      expect(cloneSpy).toHaveBeenCalledTimes(1);
      trainer0[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);

      cloneSpy.mockClear();

      // Single memoized snapshot shared across multiple calls and across trainable view.
      const snapshots: WeightsContainer[] = [];
      let snapshotValuesAtEnd: number[] = [];
      const client1 = new FakeFederatedClient(task);
      const trainer1 = new Trainer(task, client1, {
        trainingHooks: [
          {
            onRoundBegin: (ctx) => {
              snapshots.push(ctx.roundStartWeights());
              snapshots.push(ctx.roundStartTrainableWeights());
            },
            onEpochBegin: (ctx) => {
              snapshots.push(ctx.roundStartTrainableWeights());
            },
            onRoundEnd: async (ctx) => {
              const s = ctx.roundStartWeights();
              snapshots.push(s);
              snapshotValuesAtEnd = [...(await s.weights[0].data())];
            },
          },
        ],
      });
      trainer1.model = new FakeModel("tabular", [5, 6], 2);
      await runAllRounds(trainer1, createTabularDataset(2));

      expect(snapshots).toHaveLength(4);
      expect(snapshots[0]).toBe(snapshots[3]);
      expect(snapshots[1]).toBe(snapshots[2]);
      expect(snapshots[1].weights).toEqual(snapshots[0].weights);
      expect(snapshotValuesAtEnd).toEqual([5, 6]);
      // 1 clone for roundStartWeights + 1 clone inside FakeFederatedClient.
      expect(cloneSpy).toHaveBeenCalledTimes(2);
      trainer1[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);

      // Throws if requested during training without being primed in onRoundBegin.
      const client2 = new FakeFederatedClient(task);
      const trainer2 = new Trainer(task, client2, {
        trainingHooks: [
          {
            onEpochBegin: (ctx) => {
              ctx.roundStartWeights();
            },
          },
        ],
      });
      trainer2.model = new FakeModel("tabular", [1, 2]);
      await expect(
        runAllRounds(trainer2, createTabularDataset(1)),
      ).rejects.toThrow("must be requested in onRoundBegin");
      trainer2[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("chains CommunicationTransforms without leaking intermediates and passes raw global weights to finishRound", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 1, roundDuration: 1 });
    const client = new FakeFederatedClient(task);
    client.nextAggregatedValues = [[10, 20]];

    const t1: CommunicationTransform<"tabular"> = {
      onBeforeCommunication: (w) => w.map((t) => t.add(1)),
      onAfterAggregation: (w) => w.mul(2),
    };
    const t2: CommunicationTransform<"tabular"> = {
      onBeforeCommunication: (w) => w, // pass-through returning input unchanged
    };
    const t3: CommunicationTransform<"tabular"> = {
      onBeforeCommunication: (w) => w.mul(10),
      onAfterAggregation: (w) => w.map((t) => t.add(5)),
    };

    const trainer = new Trainer(task, client, {
      communicationTransforms: [t1, t2, t3],
    });
    const model = new FakeModel("tabular", [1, 2], 3);
    trainer.model = model;

    const roundBaseline = tf.memory().numTensors;
    try {
      await runAllRounds(trainer, createTabularDataset(1));
      expect(tf.memory().numTensors).toBe(roundBaseline);

      // [1, 2] + 3 (1 batch) = [4, 5] -> +1 = [5, 6] -> *10 = [50, 60]
      expect(client.receivedFromClient[0]).toEqual([[50, 60]]);
      // Global [10, 20] -> *2 = [20, 40] -> +5 = [25, 45]
      expect([...(await model.weights.weights[0].data())]).toEqual([25, 45]);
      // Decentralized newcomer sync must receive unmodified global [10, 20].
      expect(client.finishRoundSnapshots[0]).toEqual([[10, 20]]);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it.each(["return", "throw"] as const)(
    "disposes snapshots when the round generator exits via %s",
    async (exit) => {
      const baseline = tf.memory().numTensors;
      const task = createTabularTask({ epochs: 1 });
      const trainer = new Trainer(task, new FakeFederatedClient(task), {
        trainingHooks: [
          { onRoundBegin: (ctx) => void ctx.roundStartWeights() },
        ],
      });
      trainer.model = new FakeModel("tabular", [1, 2]);
      const roundBaseline = tf.memory().numTensors;
      const trainGen = trainer.train(createTabularDataset());

      try {
        const firstRound = await trainGen.next();
        assert(!firstRound.done);
        const firstEpoch = await firstRound.value.next();
        assert(!firstEpoch.done);
        await firstEpoch.value.next();
        expect(tf.memory().numTensors).toBeGreaterThan(roundBaseline);

        if (exit === "return") {
          await firstRound.value.return({ epochs: List(), participants: 0 });
        } else {
          await expect(
            firstRound.value.throw(new Error("abort round")),
          ).rejects.toThrow("abort round");
        }

        expect(tf.memory().numTensors).toBe(roundBaseline);
      } finally {
        await trainGen.return();
        trainer[Symbol.dispose]();
        expect(tf.memory().numTensors).toBe(baseline);
      }
    },
  );

  it("disposes intermediate weights when a later transform throws", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 1 });
    const trainer = new Trainer(task, new FakeFederatedClient(task), {
      communicationTransforms: [
        { onBeforeCommunication: (weights) => weights.map((t) => t.add(1)) },
        {
          onBeforeCommunication: () => {
            throw new Error("transform boom");
          },
        },
      ],
    });
    trainer.model = new FakeModel("tabular", [1, 2]);
    const roundBaseline = tf.memory().numTensors;

    try {
      await expect(
        runAllRounds(trainer, createTabularDataset()),
      ).rejects.toThrow("transform boom");
      expect(tf.memory().numTensors).toBe(roundBaseline);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("disposes each hook and transform once even when shared or when a dispose throws", () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask();
    const client = new FakeFederatedClient(task);

    const sharedDispose = vi.fn();
    const throwingDispose = vi.fn(() => {
      throw new Error("dispose boom");
    });
    const afterDispose = vi.fn();

    const shared: TrainingHook<"tabular"> & CommunicationTransform<"tabular"> =
      {
        [Symbol.dispose]: sharedDispose,
      };
    const throwing: TrainingHook<"tabular"> = {
      [Symbol.dispose]: throwingDispose,
    };
    const after: CommunicationTransform<"tabular"> = {
      [Symbol.dispose]: afterDispose,
    };

    const trainer = new Trainer(task, client, {
      trainingHooks: [shared, throwing],
      communicationTransforms: [shared, after],
    });
    trainer.model = new FakeModel("tabular", [1, 2]);

    expect(() => trainer[Symbol.dispose]()).toThrow("dispose boom");
    expect(sharedDispose).toHaveBeenCalledTimes(1);
    expect(throwingDispose).toHaveBeenCalledTimes(1);
    expect(afterDispose).toHaveBeenCalledTimes(1);
    expect(() => trainer.model).toThrow("not been set");
    expect(tf.memory().numTensors).toBe(baseline);
  });

  it("attaches DifferentialPrivacyTransform from task config after programmatic transforms without leaking", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({
      epochs: 2,
      roundDuration: 1,
      precommunication: {
        privacy: { clippingRadius: 1, epsilon: 1e6, delta: 1e-5 },
      },
    });
    const client = new FakeFederatedClient(task);

    const programmatic: CommunicationTransform<"tabular"> = {
      onBeforeCommunication: (w) => w.map((t) => t.add(1)),
    };

    const trainer = new Trainer(task, client, {
      communicationTransforms: [programmatic],
    });
    trainer.model = new FakeModel("tabular", [0, 0]);

    const roundBaseline = tf.memory().numTensors;
    try {
      await runAllRounds(trainer, createTabularDataset(2));
      expect(tf.memory().numTensors).toBe(roundBaseline);

      // Training and the programmatic transform produce [3, 3] before clipping.
      for (const weight of client.receivedFromClient[0][0]) {
        expect(weight).toBeCloseTo(1 / Math.sqrt(2), 2);
      }
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("keeps cached iteration-based rounds in sync with the planned count", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTextTask({
      epochs: 2,
      precommunication: {
        privacy: { clippingRadius: 5, epsilon: 1e6, delta: 1e-5 },
      },
    });
    const dataset = new Dataset(createTextBatches(3)).cached();
    const size = vi.spyOn(dataset, "size");

    const seen: Array<{
      clientRound: number;
      totalClientRounds: number;
      batchCount: number;
    }> = [];
    const client = new FakeFederatedClient(task);
    const trainer = new Trainer(task, client, {
      trainingHooks: [
        {
          onRoundEnd: async (ctx) => {
            seen.push({
              clientRound: ctx.clientRound,
              totalClientRounds: await ctx.getTotalClientRounds(),
              batchCount: ctx.batchCount,
            });
          },
        },
      ],
    });
    trainer.model = new FakeModel("text", [0, 0]);

    const roundBaseline = tf.memory().numTensors;
    try {
      const roundLogs = await runAllRounds(trainer, dataset);
      expect(tf.memory().numTensors).toBe(roundBaseline);
      expect(roundLogs).toHaveLength(4);
      expect(size).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([
        { clientRound: 0, totalClientRounds: 4, batchCount: 2 },
        { clientRound: 1, totalClientRounds: 4, batchCount: 1 },
        { clientRound: 2, totalClientRounds: 4, batchCount: 2 },
        { clientRound: 3, totalClientRounds: 4, batchCount: 1 },
      ]);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it.each(["stopTraining", "return"] as const)(
    "releases the round snapshot when epoch-based training ends via %s",
    async (exit) => {
      const baseline = tf.memory().numTensors;
      const task = createTabularTask({ epochs: 2, roundDuration: 1 });
      const client = new FakeFederatedClient(task);
      const trainer = new Trainer(task, client, {
        trainingHooks: [
          {
            onRoundBegin: (ctx) => {
              ctx.roundStartWeights();
            },
          },
        ],
      });
      trainer.model = new FakeModel("tabular", [1, 2]);
      const afterModel = tf.memory().numTensors;

      const trainIter = trainer.train(createTabularDataset(2));
      try {
        const firstRound = await trainIter.next();
        assert(!firstRound.done);
        const firstEpoch = await firstRound.value.next();
        assert(!firstEpoch.done);
        const firstBatch = await firstEpoch.value.next();
        assert(!firstBatch.done);

        expect(tf.memory().numTensors).toBeGreaterThan(afterModel);
        if (exit === "stopTraining") {
          await trainer.stopTraining();
          expect(client.receivedFromClient).toHaveLength(0);
          for await (const _ of firstEpoch.value);
          expect((await firstRound.value.next()).done).toBe(true);
          expect((await trainIter.next()).done).toBe(true);
          expect(client.receivedFromClient).toEqual([[[3, 4]]]);
        } else {
          await trainIter.return();
          expect(client.receivedFromClient).toHaveLength(0);
        }
        expect(tf.memory().numTensors).toBe(afterModel);
      } finally {
        await trainIter.return();
        trainer[Symbol.dispose]();
        expect(tf.memory().numTensors).toBe(baseline);
      }
    },
  );

  it("disposes round-start snapshots when breaking out of Disco.trainByBatch() and closing", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 2, roundDuration: 1 });

    class FakeDiscoClient extends FakeFederatedClient {
      readonly #model = new FakeModel("tabular", [1, 2]);

      override async connect(): Promise<Model<DataType>> {
        return Promise.resolve(this.#model);
      }

      override async disconnect(): Promise<void> {
        return Promise.resolve();
      }
    }

    const client = new FakeDiscoClient(task);
    const afterModel = tf.memory().numTensors;
    const disco = new Disco(task, client, {
      trainingHooks: [
        {
          onRoundBegin: (ctx) => {
            ctx.roundStartWeights();
          },
        },
      ],
    });
    const rawDataset = new Dataset<DataFormat.Raw["tabular"]>([
      { x: "1", y: "1" },
      { x: "2", y: "0" },
    ]);

    try {
      for await (const _ of disco.trainByBatch(rawDataset)) {
        // Snapshot is held while iterating inside the round.
        expect(tf.memory().numTensors).toBeGreaterThan(afterModel);
        break;
      }
      // Breaking out of trainByBatch() must close the inner round generator immediately.
      expect(tf.memory().numTensors).toBe(afterModel);
    } finally {
      await disco.close();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it.each(["stopTraining", "return"] as const)(
    "closes the dataset source when iteration-based training ends via %s",
    async (exit) => {
      const baseline = tf.memory().numTensors;
      const task = createTextTask();

      let readCount = 0;
      const closeSource = vi.fn();
      const dataset = new Dataset(async function* () {
        try {
          for (const batch of createTextBatches(10)) {
            readCount++;
            yield await Promise.resolve(batch);
          }
        } finally {
          closeSource();
        }
      })
        .flatten()
        .batch(1)
        .cached();

      const client = new FakeFederatedClient(task);
      const trainer = new Trainer(task, client, {
        trainingHooks: [
          {
            onRoundBegin: () => {},
          },
        ],
      });
      trainer.model = new FakeModel("text", [0, 0]);

      const trainIter = trainer.train(dataset);
      try {
        const firstRound = await trainIter.next();
        assert(!firstRound.done);
        // Only 1 batch is peeked before yielding round 0; no full dataset.size() scan occurs.
        expect(readCount).toBe(1);
        const firstEpoch = await firstRound.value.next();
        assert(!firstEpoch.done);
        await firstEpoch.value.next();
        if (exit === "stopTraining") {
          await trainer.stopTraining();
          expect(closeSource).not.toHaveBeenCalled();
          for await (const _ of firstEpoch.value);
          expect((await firstRound.value.next()).done).toBe(true);
          expect((await trainIter.next()).done).toBe(true);
          expect(client.receivedFromClient).toHaveLength(1);
          expect(readCount).toBe(2);
        } else {
          await trainIter.return();
          expect(client.receivedFromClient).toHaveLength(0);
        }
        expect(closeSource).toHaveBeenCalledTimes(1);
      } finally {
        await trainIter.return();
        trainer[Symbol.dispose]();
        expect(tf.memory().numTensors).toBe(baseline);
      }
    },
  );

  it("exposes a zero-copy roundStartTrainableWeights view filtered by trainableMask", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 1, roundDuration: 1 });
    const client = new FakeFederatedClient(task);
    const cloneSpy = vi.spyOn(WeightsContainer.prototype, "clone");

    let allWeightsRef: WeightsContainer | undefined;
    let trainableViewRef1: WeightsContainer | undefined;
    let trainableViewRef2: WeightsContainer | undefined;
    let trainableValues: number[][] = [];

    const trainer = new Trainer(task, client, {
      trainingHooks: [
        {
          onRoundBegin: async (ctx) => {
            allWeightsRef = ctx.roundStartWeights();
            trainableViewRef1 = ctx.roundStartTrainableWeights();
            trainableViewRef2 = ctx.roundStartTrainableWeights();
            trainableValues = (
              await Promise.all(trainableViewRef1.weights.map((w) => w.data()))
            ).map((arr) => [...arr]);
          },
        },
      ],
    });
    trainer.model = new FakeModel("tabular", [[10], [99], [20]], 1, [
      true,
      false,
      true,
    ]);

    try {
      await runAllRounds(trainer, createTabularDataset(1));
      assert(allWeightsRef !== undefined && trainableViewRef1 !== undefined);
      expect(trainableViewRef1).toBe(trainableViewRef2);
      expect(trainableViewRef1.weights).toEqual([
        allWeightsRef.weights[0],
        allWeightsRef.weights[2],
      ]);
      expect(trainableValues).toEqual([[10], [20]]);
      // 1 clone for roundStartWeights (cached across trainable views) + 1 in FakeFederatedClient.
      expect(cloneSpy).toHaveBeenCalledTimes(2);
    } finally {
      cloneSpy.mockRestore();
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("drives TFJS training hooks end-to-end through Trainer without leaking tensors", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 2, roundDuration: 1 });
    const client = new FakeFederatedClient(task);

    const seenStages: string[] = [];
    const trainer = new Trainer(task, client, {
      trainingHooks: [
        {
          onRoundBegin: (ctx) => {
            seenStages.push(`roundBegin:${ctx.clientRound}`);
            ctx.roundStartTrainableWeights();
          },
          onBatchBegin: (ctx) => {
            seenStages.push(`batchBegin:${ctx.batch}:${ctx.batchCount}`);
          },
          computeLoss: (baseLoss, ctx) =>
            tf.tidy(() => {
              const start = ctx.roundStartTrainableWeights();
              const curr = ctx.model.trainableWeights;
              const diff = tf.addN(
                curr.weights.map((w, i) =>
                  w.sub(start.weights[i]).square().sum(),
                ),
              );
              return baseLoss.add(diff.mul(0.05)).asScalar();
            }),
          onBatchEnd: (_logs, ctx) => {
            seenStages.push(`batchEnd:${ctx.batch}:${ctx.batchCount}`);
          },
          onRoundEnd: (ctx) => {
            seenStages.push(`roundEnd:${ctx.clientRound}:${ctx.batchCount}`);
          },
        },
      ],
    });

    const raw = tf.sequential({
      layers: [
        tf.layers.dense({ inputShape: [1], units: 1, activation: "sigmoid" }),
      ],
    });
    raw.compile({
      optimizer: "sgd",
      loss: "binaryCrossentropy",
      metrics: ["accuracy"],
    });
    trainer.model = new TFJS("tabular", raw);

    try {
      await runAllRounds(trainer, createTabularDataset(2));
      expect(seenStages).toEqual([
        "roundBegin:0",
        "batchBegin:0:0",
        "batchEnd:0:1",
        "batchBegin:1:1",
        "batchEnd:1:2",
        "roundEnd:0:2",
        "roundBegin:1",
        "batchBegin:0:0",
        "batchEnd:0:1",
        "batchBegin:1:1",
        "batchEnd:1:2",
        "roundEnd:1:2",
      ]);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });
});
