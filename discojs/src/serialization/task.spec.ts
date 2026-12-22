import { describe, expect, it } from "vitest";

import { defaultTasks, Task } from "#root/index";
import { deserializeFromJSON, serializeToJSON } from "#serialization/task";

it.each([defaultTasks.wikitext, defaultTasks.shakespeare])(
  "can encode what it decodes",
  async (provider) => {
    const task = await provider.getTask();

    const serialized = serializeToJSON(task);
    const deserialized = await deserializeFromJSON(serialized);

    expect(deserialized).to.be.deep.equal(task);
  },
);

describe("legacy field rejection", () => {
  it("rejects legacy top-level privacy instead of silently stripping it", async () => {
    const fedTask = await defaultTasks.titanic.getTask();
    const fedWithLegacyPrivacy = {
      ...fedTask,
      trainingInformation: {
        ...fedTask.trainingInformation,
        privacy: { differentialPrivacy: { epsilon: 1, delta: 1e-5 } },
      },
    };

    expect(() => Task.schema.parse(fedWithLegacyPrivacy)).toThrow(
      /precommunication\.privacy/,
    );
    await expect(
      deserializeFromJSON(
        fedWithLegacyPrivacy as unknown as Parameters<
          typeof deserializeFromJSON
        >[0],
      ),
    ).rejects.toThrow(/precommunication\.privacy/);

    const decTask = await defaultTasks.cifar10.getTask();
    const decWithLegacyPrivacy = {
      ...decTask,
      trainingInformation: {
        ...decTask.trainingInformation,
        privacy: { differentialPrivacy: { epsilon: 1, delta: 1e-5 } },
      },
    };

    expect(() => Task.schema.parse(decWithLegacyPrivacy)).toThrow(
      /precommunication\.privacy/,
    );
  });
});

describe("metrics field", () => {
  it.each([undefined, [], ["mae", "mse"]])(
    "roundtrips trainingInformation.metrics = %j",
    async (metrics) => {
      const base = await defaultTasks.titanic.getTask();
      const task = {
        ...base,
        trainingInformation: {
          ...base.trainingInformation,
          ...(metrics !== undefined ? { metrics } : {}),
        },
      };

      const deserialized = await deserializeFromJSON(serializeToJSON(task));
      expect(deserialized.trainingInformation.metrics).toEqual(metrics);
    },
  );

  it("rejects duplicate metrics", async () => {
    const base = await defaultTasks.titanic.getTask();
    const task = {
      ...base,
      trainingInformation: {
        ...base.trainingInformation,
        metrics: ["mae", "mae"],
      },
    };

    expect(() => Task.schema.parse(task)).toThrow(/unique/);
  });
});
