import type { Task } from "@epfml/discojs";
import { defaultModels, defaultTasks } from "@epfml/discojs";
import { describe, it } from "vitest";
import {
  reachDecentralizedConsensus,
  reachWeightedDecentralizedConsensus,
  runTenCifar10Consensus,
  startServer,
} from "../helpers.js";

describe("end-to-end decentralized mean", { timeout: 50_000 }, () => {
  it("single round of cifar 10 with three mean aggregators yields consensus", async () => {
    const url = await startServer(
      defaultModels.CIFAR10Classifier,
      defaultTasks.cifar10,
    );
    await reachDecentralizedConsensus(url, "mean");
  });

  it("several rounds of cifar 10 with three mean aggregators yields consensus", async () => {
    const url = await startServer(
      defaultModels.CIFAR10Classifier,
      defaultTasks.cifar10,
    );
    await reachDecentralizedConsensus(url, "mean", 3);
  });

  it("single round of cifar 10 with unequal numbers of samples yields their weighted mean", async () => {
    const baseTask = await defaultTasks.cifar10.getTask();
    const task: Task<"image", "decentralized"> = {
      ...baseTask,
      trainingInformation: {
        ...baseTask.trainingInformation,
        aggregation: { strategy: "mean", params: { weightBySamples: true } },
      },
    };
    const url = await startServer(defaultModels.CIFAR10Classifier, {
      ...defaultTasks.cifar10,
      getTask: () => Promise.resolve(task),
    });
    await reachWeightedDecentralizedConsensus(url, task);
  });

  /**
   * Unit tests with 10 participants
   */
  it(
    "ten cifar10 users reach consensus with mean aggregation",
    { timeout: 300_000 },
    async () => {
      await runTenCifar10Consensus({
        aggregation: { strategy: "mean", params: { weightBySamples: false } },
        epochs: 3,
      });
    },
  );
});
