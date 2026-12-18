import { describe, expect, it } from "vitest";

import { MeanAggregator } from "#aggregator/index";
import { FederatedClient } from "#client/federated/federated_client";
import { titanic } from "#root/default_tasks/titanic";

describe("client", () => {
  it("rejects an aggregator disagreeing with the task on weighting by samples", async () => {
    const url = new URL("http://localhost"); // never connected to
    const task = await titanic.getTask(); // does not weight by samples by default
    const weighted = new MeanAggregator(0, 1, "absolute", true);

    expect(() => new FederatedClient(url, task, weighted)).to.throw();
  });
});
