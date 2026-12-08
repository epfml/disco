import * as tf from "@tensorflow/tfjs";
import { List, Range } from "immutable";
import { assert, describe, expect, it, vi } from "vitest";

import { MeanAggregator } from "#aggregator/index";
import { Client } from "#client/client";
import { Dataset } from "#dataset/index";
import type { Batched } from "#dataset/index";
import type { BatchLogs } from "#models/index";
import { EpochLogs, Model, Tokenizer } from "#models/index";
import type { Task } from "#task/index";
import { Disco } from "#training/disco";
import type {
  CommunicationTransform,
  HookContext,
  TrainingHook,
} from "#training/hooks";
import { Trainer } from "#training/trainer";
import type { IterationTrainableTextModel } from "#training/types";
import type { DataFormat, DataType } from "#types/index";
import * as async_iterator from "#utils/async_iterator";
import { WeightsContainer } from "#weights/index";

class FakeTabularModel extends Model<"tabular"> {
  readonly datatype = "tabular" as const;
  readonly #vars: tf.Variable[];
  readonly #deltaPerBatch: number;

  constructor(initialValues: number[][], deltaPerBatch = 1) {
    super();
    this.#vars = initialValues.map((values) => {
      const initial = tf.tensor1d(values);
      try {
        return tf.variable(initial);
      } finally {
        initial.dispose();
      }
    });
    this.#deltaPerBatch = deltaPerBatch;
  }

  override get weights(): WeightsContainer {
    return new WeightsContainer(this.#vars);
  }

  override set weights(ws: WeightsContainer) {
    ws.weights.forEach((tensor, i) => {
      this.#vars[i].assign(tensor);
    });
  }

  async readValues(): Promise<number[][]> {
    return (await Promise.all(this.#vars.map((v) => v.data()))).map((arr) => [
      ...arr,
    ]);
  }

  override async *train(
    trainingDataset: Dataset<Batched<DataFormat.ModelEncoded["tabular"]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded["tabular"]>>,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    let logs = List<BatchLogs>();
    for await (const _ of trainingDataset) {
      tf.tidy(() => {
        for (const v of this.#vars) {
          v.assign(v.add(this.#deltaPerBatch));
        }
      });
      const entry: BatchLogs = {
        loss: 0.5,
        accuracy: 1,
        memoryUsage: 0,
      };
      yield entry;
      logs = logs.push(entry);
    }
    const validation =
      validationDataset !== undefined
        ? await this.evaluate(validationDataset)
        : undefined;
    return new EpochLogs(logs, 1, validation);
  }

  override evaluate(
    _validationDataset?: Dataset<Batched<DataFormat.ModelEncoded["tabular"]>>,
  ): Promise<{ accuracy: number; loss: number }> {
    return Promise.resolve({ accuracy: 1, loss: 0 });
  }

  override predict(): Promise<Batched<DataFormat.ModelEncoded["tabular"][1]>> {
    return Promise.resolve(List([0]));
  }

  override dispose(): void {
    this.#vars.forEach((v) => v.dispose());
  }
}

class FakeIterationTextModel
  extends Model<"text">
  implements IterationTrainableTextModel
{
  readonly datatype = "text" as const;
  readonly #vars: tf.Variable[];

  constructor(initialValues: number[][]) {
    super();
    this.#vars = initialValues.map((values) => {
      const initial = tf.tensor1d(values);
      try {
        return tf.variable(initial);
      } finally {
        initial.dispose();
      }
    });
  }

  override get weights(): WeightsContainer {
    return new WeightsContainer(this.#vars);
  }

  override set weights(ws: WeightsContainer) {
    ws.weights.forEach((tensor, i) => {
      this.#vars[i].assign(tensor);
    });
  }

  override async *train(
    _trainingDataset: Dataset<Batched<DataFormat.ModelEncoded["text"]>>,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    return Promise.resolve(new EpochLogs([], 0));
  }

  async *trainNextBatches(
    trainingIterator: AsyncIterator<Batched<DataFormat.ModelEncoded["text"]>>,
    maxBatchCount: number,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded["text"]>>,
    setDone?: (done: boolean) => void,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    let logs = List<BatchLogs>();
    let done = false;
    for (let i = 0; i < maxBatchCount; i++) {
      const next = await trainingIterator.next();
      if (next.done === true) {
        done = true;
        break;
      }
      tf.tidy(() => {
        for (const v of this.#vars) {
          v.assign(v.add(1));
        }
      });
      const entry: BatchLogs = { loss: 0.5, accuracy: 1, memoryUsage: 0 };
      yield entry;
      logs = logs.push(entry);
    }
    const validation =
      validationDataset !== undefined
        ? await this.evaluate(validationDataset)
        : undefined;
    setDone?.(done);
    return new EpochLogs(logs, 1, validation);
  }

  override evaluate(
    _validationDataset?: Dataset<Batched<DataFormat.ModelEncoded["text"]>>,
  ): Promise<{ accuracy: number; loss: number }> {
    return Promise.resolve({ accuracy: 1, loss: 0 });
  }

  override predict(): Promise<Batched<DataFormat.ModelEncoded["text"][1]>> {
    return Promise.resolve(List([0]));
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
      aggregation: { strategy: "mean" },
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
    const contexts: Array<
      Pick<
        HookContext<"tabular">,
        | "clientRound"
        | "sessionRound"
        | "totalClientRounds"
        | "epoch"
        | "batchCount"
      > & { stage: string }
    > = [];
    const record = (stage: string, ctx: HookContext<"tabular">) => {
      events.push(stage);
      contexts.push({
        stage,
        clientRound: ctx.clientRound,
        sessionRound: ctx.sessionRound,
        totalClientRounds: ctx.totalClientRounds,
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
      onBeforeCommunication: (w, ctx) => {
        record("transform.onBeforeCommunication", ctx);
        return w;
      },
      onAfterAggregation: (w, ctx) => {
        record("transform.onAfterAggregation", ctx);
        return w;
      },
    };

    const trainer = new Trainer(task, client, {
      trainingHooks: [hook],
      communicationTransforms: [transform],
    });
    trainer.model = new FakeTabularModel([[0, 0]], 1);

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

      expect(contexts.slice(0, 8)).toEqual([
        {
          stage: "hook.onRoundBegin",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: undefined,
          batchCount: 0,
        },
        {
          stage: "hook.onEpochBegin",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: 0,
          batchCount: 0,
        },
        {
          stage: "hook.onEpochEnd",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: 0,
          batchCount: 3,
        },
        {
          stage: "hook.onEpochBegin",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: 1,
          batchCount: 3,
        },
        {
          stage: "hook.onEpochEnd",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: 1,
          batchCount: 6,
        },
        {
          stage: "transform.onBeforeCommunication",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: undefined,
          batchCount: 6,
        },
        {
          stage: "transform.onAfterAggregation",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: undefined,
          batchCount: 6,
        },
        {
          stage: "hook.onRoundEnd",
          clientRound: 0,
          sessionRound: 10,
          totalClientRounds: 2,
          epoch: undefined,
          batchCount: 6,
        },
      ]);

      expect(contexts.find((c) => c.clientRound === 1)?.sessionRound).toBe(11);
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
      trainer0.model = new FakeTabularModel([[5, 6]], 2);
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
      trainer1.model = new FakeTabularModel([[5, 6]], 2);
      await runAllRounds(trainer1, createTabularDataset(2));

      expect(snapshots).toHaveLength(4);
      expect(new Set(snapshots).size).toBe(1);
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
      trainer2.model = new FakeTabularModel([[1, 2]], 1);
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
    const model = new FakeTabularModel([[1, 2]], 3);
    trainer.model = model;

    const roundBaseline = tf.memory().numTensors;
    try {
      await runAllRounds(trainer, createTabularDataset(1));
      expect(tf.memory().numTensors).toBe(roundBaseline);

      // [1, 2] + 3 (1 batch) = [4, 5] -> +1 = [5, 6] -> *10 = [50, 60]
      expect(client.receivedFromClient[0]).toEqual([[50, 60]]);
      // Global [10, 20] -> *2 = [20, 40] -> +5 = [25, 45]
      expect(await model.readValues()).toEqual([[25, 45]]);
      // Decentralized newcomer sync must receive unmodified global [10, 20].
      expect(client.finishRoundSnapshots[0]).toEqual([[10, 20]]);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("disposes snapshots and intermediate transforms on aborted rounds or thrown errors", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 1, roundDuration: 1 });
    const dataset = createTabularDataset(2);

    // 1. AsyncGenerator.return() mid-round after roundStartWeights() has been cloned.
    {
      const client = new FakeFederatedClient(task);
      const trainer = new Trainer(task, client, {
        trainingHooks: [
          { onRoundBegin: (ctx) => void ctx.roundStartWeights() },
        ],
      });
      trainer.model = new FakeTabularModel([[1, 2]], 1);
      const roundBaseline = tf.memory().numTensors;

      const trainGen = trainer.train(dataset);
      const firstRound = await trainGen.next();
      assert(!firstRound.done);
      const firstEpoch = await firstRound.value.next();
      assert(!firstEpoch.done);
      await firstEpoch.value.next(); // run 1 batch
      await firstRound.value.return({ epochs: List(), participants: 0 });
      await trainGen.return();

      expect(tf.memory().numTensors).toBe(roundBaseline);
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }

    // 2. AsyncGenerator.throw() mid-round.
    {
      const client = new FakeFederatedClient(task);
      const trainer = new Trainer(task, client, {
        trainingHooks: [
          { onRoundBegin: (ctx) => void ctx.roundStartWeights() },
        ],
      });
      trainer.model = new FakeTabularModel([[1, 2]], 1);
      const roundBaseline = tf.memory().numTensors;

      const trainGen = trainer.train(dataset);
      const firstRound = await trainGen.next();
      assert(!firstRound.done);
      const firstEpoch = await firstRound.value.next();
      assert(!firstEpoch.done);
      await expect(
        firstRound.value.throw(new Error("abort round")),
      ).rejects.toThrow("abort round");
      await trainGen.return();

      expect(tf.memory().numTensors).toBe(roundBaseline);
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }

    // 3. Transform throws after an earlier transform allocated intermediate weights.
    {
      const client = new FakeFederatedClient(task);
      const trainer = new Trainer(task, client, {
        communicationTransforms: [
          {
            onBeforeCommunication: (w) => {
              const offset = WeightsContainer.of([1, 1]);
              try {
                return w.add(offset);
              } finally {
                offset.dispose();
              }
            },
          },
          {
            onBeforeCommunication: () => {
              throw new Error("transform boom");
            },
          },
        ],
      });
      trainer.model = new FakeTabularModel([[1, 2]], 1);
      const roundBaseline = tf.memory().numTensors;

      await expect(runAllRounds(trainer, dataset)).rejects.toThrow(
        "transform boom",
      );
      expect(tf.memory().numTensors).toBe(roundBaseline);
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
    trainer.model = new FakeTabularModel([[1, 2]], 1);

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
        privacy: { clippingRadius: 5, epsilon: 1e6, delta: 1e-5 },
      },
    });
    const client = new FakeFederatedClient(task);

    const programmatic: CommunicationTransform<"tabular"> = {
      onBeforeCommunication: (w) => w.map((t) => t.add(1)),
    };

    const trainer = new Trainer(task, client, {
      communicationTransforms: [programmatic],
    });
    trainer.model = new FakeTabularModel([[0, 0]], 1);

    const roundBaseline = tf.memory().numTensors;
    try {
      await runAllRounds(trainer, createTabularDataset(2));
      expect(tf.memory().numTensors).toBe(roundBaseline);

      // 2 batches add +2 locally; programmatic adds +1 -> update from 0 is [3, 3] (norm ~4.24 < 5).
      // DP runs AFTER programmatic with high epsilon, so client receives ~[3, 3] in round 0.
      expect(client.receivedFromClient[0][0][0]).toBeCloseTo(3, 2);
      expect(client.receivedFromClient[0][0][1]).toBeCloseTo(3, 2);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("runs iteration-based rounds through the shared round executor without leaking", async () => {
    const baseline = tf.memory().numTensors;
    const task: Task<"text", "federated"> = {
      id: "fake-gpt",
      dataType: "text",
      displayInformation: {
        title: "Fake GPT",
        summary: { preview: "preview", overview: "overview" },
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: { strategy: "mean" },
        minNbOfParticipants: 1,
        epochs: 2,
        roundDuration: 1,
        roundIterations: 2,
        validationSplit: 0,
        batchSize: 1,
        contextLength: 4,
        tensorBackend: "gpt",
        tokenizer: await Tokenizer.from_pretrained("Xenova/gpt2"),
        precommunication: {
          privacy: { clippingRadius: 5, epsilon: 1e6, delta: 1e-5 },
        },
      },
    };
    const batches = Range(0, 3)
      .map(() => List<[List<number>, number]>([[List([1, 2]), 3]]))
      .toArray();
    const dataset = new Dataset(batches);

    const seen: Array<{
      clientRound: number;
      totalClientRounds: number;
      batchCount: number;
    }> = [];
    const client = new FakeFederatedClient(task);
    const trainer = new Trainer(task, client, {
      trainingHooks: [
        {
          onRoundEnd: (ctx) => {
            seen.push({
              clientRound: ctx.clientRound,
              totalClientRounds: ctx.totalClientRounds,
              batchCount: ctx.batchCount,
            });
          },
        },
      ],
    });
    trainer.model = new FakeIterationTextModel([[0, 0]]);

    const roundBaseline = tf.memory().numTensors;
    try {
      const roundLogs = await runAllRounds(trainer, dataset);
      expect(tf.memory().numTensors).toBe(roundBaseline);
      expect(roundLogs).toHaveLength(4);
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

  it("disposes round-start snapshots when stopTraining() is called mid-round", async () => {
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
    trainer.model = new FakeTabularModel([[1, 2]], 1);
    const afterModel = tf.memory().numTensors;

    const trainIter = trainer.train(createTabularDataset(2));
    try {
      const firstRound = await trainIter.next();
      assert(!firstRound.done);
      const firstEpoch = await firstRound.value.next();
      assert(!firstEpoch.done);
      const firstBatch = await firstEpoch.value.next();
      assert(!firstBatch.done);

      // Snapshot must be allocated mid-round and freed by stopTraining() itself.
      expect(tf.memory().numTensors).toBeGreaterThan(afterModel);
      await trainer.stopTraining();
      expect(tf.memory().numTensors).toBe(afterModel);
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("disposes round-start snapshots when breaking out of Disco.trainByBatch() and closing", async () => {
    const baseline = tf.memory().numTensors;
    const task = createTabularTask({ epochs: 2, roundDuration: 1 });

    class FakeDiscoClient extends FakeFederatedClient {
      readonly #model = new FakeTabularModel([[1, 2]], 1);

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

  it("does not scan the full dataset in roundIterations mode when no hook requests totalClientRounds", async () => {
    const baseline = tf.memory().numTensors;
    const task: Task<"text", "federated"> = {
      id: "fake-gpt",
      dataType: "text",
      displayInformation: {
        title: "Fake GPT",
        summary: { preview: "preview", overview: "overview" },
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: { strategy: "mean" },
        minNbOfParticipants: 1,
        epochs: 1,
        roundDuration: 1,
        roundIterations: 2,
        validationSplit: 0,
        batchSize: 1,
        contextLength: 4,
        tensorBackend: "gpt",
        tokenizer: new Tokenizer("Xenova/gpt2", {} as never),
      },
    };

    let readCount = 0;
    const batches = Range(0, 10)
      .map(() => List<[List<number>, number]>([[List([1, 2]), 3]]))
      .toArray();
    const dataset = new Dataset(async function* () {
      for (const batch of batches) {
        readCount++;
        yield await Promise.resolve(batch);
      }
    });

    const client = new FakeFederatedClient(task);
    const trainer = new Trainer(task, client, {
      trainingHooks: [
        {
          onRoundBegin: () => {},
        },
      ],
    });
    trainer.model = new FakeIterationTextModel([[0, 0]]);

    const trainIter = trainer.train(dataset);
    try {
      const firstRound = await trainIter.next();
      assert(!firstRound.done);
      // Only 1 batch is peeked before yielding round 0; no full dataset.size() scan occurs.
      expect(readCount).toBe(1);
      await trainer.stopTraining();
    } finally {
      trainer[Symbol.dispose]();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });
});
