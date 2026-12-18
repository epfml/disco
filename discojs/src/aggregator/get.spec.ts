import { Set } from "immutable";
import { describe, expect, it } from "vitest";

import type { Task } from "#task/index";
import { TrainingInformation, parseAggregationConfig } from "#task/index";
import { defaultTasks } from "#root/index";
import { WeightsContainer } from "#weights/index";
import { MeanAggregator } from "#aggregator/mean";
import { ByzantineRobustAggregator } from "#aggregator/byzantine";
import { getAggregator, getFederatedServerAggregator } from "#aggregator/get";

async function getByzantineTask(): Promise<Task<"tabular", "federated">> {
  const task = await defaultTasks.titanic.getTask();
  return {
    ...task,
    trainingInformation: {
      ...task.trainingInformation,
      aggregation: {
        strategy: "byzantine",
        params: {
          clippingRadius: 2,
          maxIterations: 1,
          beta: 0.9,
        },
      },
    },
  };
}

async function getSecureTask(): Promise<Task<"image", "decentralized">> {
  const task = await defaultTasks.cifar10.getTask();
  return {
    ...task,
    trainingInformation: {
      ...task.trainingInformation,
      aggregation: {
        strategy: "secure",
        params: { maxShareValue: 100 },
      },
    },
  };
}

describe("federated server aggregator", () => {
  it("builds a mean aggregator from the task", async () => {
    const task = await defaultTasks.titanic.getTask();
    const aggregator = getFederatedServerAggregator(task);
    expect(aggregator).to.be.instanceOf(MeanAggregator);
  });

  it("builds a mean aggregator weighting by samples when the task asks for it", async () => {
    const task = await defaultTasks.titanic.getTask();
    const aggregator = getFederatedServerAggregator({
      ...task,
      trainingInformation: {
        ...task.trainingInformation,
        aggregation: {
          strategy: "mean",
          params: { weightBySamples: true },
        },
      },
    });
    aggregator.setNodes(Set.of("client 1", "client 2"));

    const aggregated = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([0]), 0, 0, {
      strategy: "mean",
      nbSamples: 1,
    });
    aggregator.add("client 2", WeightsContainer.of([4]), 0, 0, {
      strategy: "mean",
      nbSamples: 3,
    });

    expect(await WeightsContainer.of([3]).equals(await aggregated)).to.be.true;
  });

  it("builds a byzantine aggregator from the task", async () => {
    const aggregator = getFederatedServerAggregator(await getByzantineTask());
    expect(aggregator).to.be.instanceOf(ByzantineRobustAggregator);
  });

  it("builds a byzantine aggregator with custom aggregation params", async () => {
    const task = await defaultTasks.titanic.getTask();
    const taskWithStrategy: Task<"tabular", "federated"> = {
      ...task,
      trainingInformation: {
        ...task.trainingInformation,
        aggregation: {
          strategy: "byzantine",
          params: { clippingRadius: 2.5, maxIterations: 3, beta: 0.8 },
        },
      },
    };
    const aggregator = getFederatedServerAggregator(taskWithStrategy);
    expect(aggregator).to.be.instanceOf(ByzantineRobustAggregator);
  });

  it("waits for every node's contribution by default", async () => {
    const task = await defaultTasks.titanic.getTask();
    const aggregator = getFederatedServerAggregator(task);
    aggregator.setNodes(Set.of("client 1", "client 2"));

    const aggregated = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([1]), 0, 0, {
      strategy: "mean",
      nbSamples: 1,
    });
    expect(aggregator.round).to.equal(0);
    aggregator.add("client 2", WeightsContainer.of([3]), 0, 0, {
      strategy: "mean",
      nbSamples: 1,
    });

    expect(await WeightsContainer.of([2]).equals(await aggregated)).to.be.true;
    expect(aggregator.round).to.equal(1);
  });

  it("allows overriding the default parameters", async () => {
    const task = await defaultTasks.titanic.getTask();
    const aggregator = getFederatedServerAggregator(task, {
      threshold: 1,
      thresholdType: "absolute",
    });
    aggregator.setNodes(Set.of("client 1", "client 2"));

    const aggregated = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([1]), 0, 0, {
      strategy: "mean",
      nbSamples: 1,
    });

    expect(await WeightsContainer.of([1]).equals(await aggregated)).to.be.true;
    expect(aggregator.round).to.equal(1);
  });
});

describe("getAggregator", () => {
  it("rejects secure aggregation with a federated override", async () => {
    const task = await getSecureTask();

    expect(() => getAggregator(task, { scheme: "federated" })).to.throw(
      /not supported for federated training/,
    );
  });

  it.each([
    { strategy: "byzantine", getTask: getByzantineTask },
    { strategy: "secure", getTask: getSecureTask },
  ])(
    "uses mean for a local override on a $strategy task",
    async ({ strategy, getTask }) => {
      const task = await getTask();

      expect(getAggregator(task, { scheme: "local" })).to.be.instanceOf(
        MeanAggregator,
      );
      expect(task.trainingInformation.aggregation.strategy).to.equal(strategy);
    },
  );
});

describe("aggregation config parsing", () => {
  it("resolves defaults for byzantine and secure", () => {
    expect(
      parseAggregationConfig("federated", {
        strategy: "byzantine",
      }),
    ).to.deep.equal({
      strategy: "byzantine",
      params: { clippingRadius: 1.0, maxIterations: 1, beta: 0.9 },
    });

    expect(
      parseAggregationConfig("decentralized", {
        strategy: "secure",
      }),
    ).to.deep.equal({
      strategy: "secure",
      params: { maxShareValue: 100 },
    });
  });

  it("ignores the selected strategy and its parameters for local training", () => {
    const config = Object.freeze({
      strategy: "secure" as const,
      params: { maxShareValue: 250 },
    });

    expect(parseAggregationConfig("local", config)).to.deep.equal({
      strategy: "mean",
    });
  });

  it("rejects unknown or misspelled keys and params on mean", () => {
    expect(() =>
      parseAggregationConfig("federated", {
        strategy: "byzantine",
        params: { clipingRadius: 2.0 },
      }),
    ).to.throw();

    expect(() =>
      parseAggregationConfig("federated", {
        strategy: "mean",
        params: { clippingRadius: 1.0 },
      }),
    ).to.throw();
  });
});

describe("precommunication config parsing", () => {
  const baseFederated = {
    scheme: "federated" as const,
    minNbOfParticipants: 2,
    aggregation: { strategy: "mean" as const },
  };

  it("normalizes empty precommunication to undefined and applies privacy default clippingRadius", () => {
    expect(
      TrainingInformation.networkToSchema.federated.parse({
        ...baseFederated,
        precommunication: {},
      }).precommunication,
    ).to.be.undefined;

    expect(
      TrainingInformation.networkToSchema.federated.parse({
        ...baseFederated,
        precommunication: {
          privacy: { epsilon: 1, delta: 1e-5 },
        },
      }).precommunication,
    ).to.deep.equal({
      privacy: { clippingRadius: 1, epsilon: 1, delta: 1e-5 },
    });
  });

  it("rejects unknown keys inside precommunication or privacy", () => {
    expect(() =>
      TrainingInformation.networkToSchema.federated.parse({
        ...baseFederated,
        precommunication: { unknownField: true },
      }),
    ).to.throw();

    expect(() =>
      TrainingInformation.networkToSchema.federated.parse({
        ...baseFederated,
        precommunication: {
          privacy: { epsilon: 1, delta: 1e-5, extra: 2 },
        },
      }),
    ).to.throw();
  });
});
