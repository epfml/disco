import { Set } from "immutable";
import { describe, expect, it } from "vitest";

import type { Task } from "#task/index";
import {
  TrainingInformation,
  aggregationConfigSchema,
  parseAggregationConfig,
} from "#task/index";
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

describe("federated server aggregator", () => {
  it("builds a mean aggregator from the task", async () => {
    const task = await defaultTasks.titanic.getTask();
    const aggregator = getFederatedServerAggregator(task);
    expect(aggregator).to.be.instanceOf(MeanAggregator);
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
    aggregator.add("client 1", WeightsContainer.of([1]), 0);
    expect(aggregator.round).to.equal(0);
    aggregator.add("client 2", WeightsContainer.of([3]), 0);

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
    aggregator.add("client 1", WeightsContainer.of([1]), 0);

    expect(await WeightsContainer.of([1]).equals(await aggregated)).to.be.true;
    expect(aggregator.round).to.equal(1);
  });

  it("rejects decentralized-only strategies outside decentralized scheme", async () => {
    const task = await defaultTasks.cifar10.getTask();
    const secureTask = {
      ...task,
      trainingInformation: {
        ...task.trainingInformation,
        aggregation: {
          strategy: "secure" as const,
          params: { maxShareValue: 100 },
        },
      },
    };

    expect(() => getAggregator(secureTask, { scheme: "federated" })).to.throw(
      /not supported for federated training/,
    );
    expect(() => getAggregator(secureTask, { scheme: "local" })).to.throw(
      /not supported for local training/,
    );
  });
});

describe("aggregation config parsing", () => {
  it("resolves defaults for byzantine and secure", () => {
    expect(
      aggregationConfigSchema.parse({
        strategy: "byzantine",
      }),
    ).to.deep.equal({
      strategy: "byzantine",
      params: { clippingRadius: 1.0, maxIterations: 1, beta: 0.9 },
    });

    expect(
      aggregationConfigSchema.parse({
        strategy: "secure",
      }),
    ).to.deep.equal({
      strategy: "secure",
      params: { maxShareValue: 100 },
    });

    expect(
      parseAggregationConfig({
        aggregation: {
          strategy: "mean",
          params: undefined,
        },
      }),
    ).to.deep.equal({
      strategy: "mean",
      params: undefined,
    });

    expect(
      aggregationConfigSchema.parse({
        strategy: "mean",
        params: {},
      }),
    ).to.deep.equal({
      strategy: "mean",
      params: undefined,
    });
  });

  it("rejects unknown or misspelled keys and params on mean", () => {
    expect(() =>
      aggregationConfigSchema.parse({
        strategy: "byzantine",
        params: { clipingRadius: 2.0 },
      }),
    ).to.throw();

    expect(() =>
      aggregationConfigSchema.parse({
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
