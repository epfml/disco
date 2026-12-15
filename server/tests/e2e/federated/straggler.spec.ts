import { Dataset, defaultModels, defaultTasks, GPT } from "@epfml/discojs";
import type { Task } from "@epfml/discojs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Participant, startServer } from "../helpers.js";

function textRows(count: number): Dataset<string> {
  return new Dataset(function* () {
    for (let i = 0; i < count; i++) yield "hello";
  });
}

describe("federated stragglers", { timeout: 100_000 }, () => {
  type Client = Participant<"text", "federated">;

  let task: Task<"text", "federated">;
  let url: URL;
  const clients: Client[] = [];

  beforeEach(async () => {
    task = await defaultTasks.wikitext.getTask();
    task.trainingInformation = {
      ...task.trainingInformation,
      minNbOfParticipants: 2,
      validationSplit: 0,
      epochs: 1,
      roundIterations: 2,
      batchSize: 1,
      contextLength: 8,
    };

    url = await startServer(
      {
        ...defaultModels.Wikitext,
        getModel: () =>
          Promise.resolve(new GPT({ contextLength: 8, maxIter: 2 })),
      },
      {
        ...defaultTasks.wikitext,
        getTask: () => Promise.resolve(task),
      },
    );
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.leave()));
  });

  function join(name: string, rows: number): Client {
    const client = new Participant<"text", "federated">(
      name,
      task,
      url,
      textRows(rows),
    );
    clients.push(client);
    return client;
  }

  it("stalls the longer client after the shorter client exhausts its data", async () => {
    const longer = join("longer", 81).startRound();
    await longer.expectStatuses("local training");
    await longer.expectParticipants(1);
    await longer.expectStatuses("not enough participants");

    const shorter = join("shorter", 49).startRound();
    await shorter.expectParticipants(2);
    await shorter.expectStatuses("local training");
    await longer.expectParticipants(2);
    await longer.expectStatuses("local training", "updating model");
    await shorter.expectStatuses("updating model");

    await Promise.all([longer.completeRound(), shorter.completeRound()]);
    await Promise.all([
      longer.expectParticipants(2),
      shorter.expectParticipants(2),
    ]);

    for (let round = 1; round < 3; round++) {
      longer.startRound();
      shorter.startRound();
      await Promise.all([longer.completeRound(), shorter.completeRound()]);
      await Promise.all([
        longer.expectStatuses("local training", "updating model"),
        shorter.expectStatuses("local training", "updating model"),
        longer.expectParticipants(2),
        shorter.expectParticipants(2),
      ]);
    }

    // At context length 8, 81/49 tokens make 10/6 batches: 5/3 rounds.
    shorter.startRound();
    await expect(shorter.completeRound()).rejects.toThrow(
      "stopped training earlier than expected",
    );
    await shorter.leave();

    await longer.expectStatuses("not enough participants");
    await longer.expectParticipants(1);
    longer.startRound();
    await longer.expectStatuses("local training", "not enough participants");
  });
});
