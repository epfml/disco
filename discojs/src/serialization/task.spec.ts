import { describe, expect, it } from "vitest";

import { defaultTasks, Task, TrainingInformation } from "#root/index";
import { deserializeFromJSON, serializeToJSON } from "#serialization/task";

it.each([
  defaultTasks.wikitext,
  defaultTasks.shakespeare,
  defaultTasks.goldfish,
])("can encode what it decodes", async (provider) => {
  const task = await provider.getTask();

  const serialized = serializeToJSON(task);
  const deserialized = await deserializeFromJSON(serialized);

  expect(deserialized).to.be.deep.equal(task);
});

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

  it("rejects legacy top-level learningRate and goldfishLoss on text tasks instead of silently stripping them", async () => {
    const textTask = await defaultTasks.wikitext.getTask();
    const withLegacyLearningRate = {
      ...textTask,
      trainingInformation: {
        ...textTask.trainingInformation,
        learningRate: 0.001,
      },
    };
    const withLegacyGoldfish = {
      ...textTask,
      trainingInformation: {
        ...textTask.trainingInformation,
        goldfishLoss: { enabled: true },
      },
    };

    expect(() => Task.schema.parse(withLegacyLearningRate)).toThrow(
      /training\.learningRate/,
    );
    expect(() => Task.schema.parse(withLegacyGoldfish)).toThrow(
      /training\.goldfishLoss/,
    );

    const serialized = serializeToJSON(textTask) as {
      trainingInformation: Record<string, unknown>;
    };
    const serializedWithLegacy = {
      ...serialized,
      trainingInformation: {
        ...serialized.trainingInformation,
        learningRate: 0.001,
      },
    };
    await expect(
      deserializeFromJSON(
        serializedWithLegacy as unknown as Parameters<
          typeof deserializeFromJSON
        >[0],
      ),
    ).rejects.toThrow(/training\.learningRate/);
  });
});

describe("training config schema", () => {
  it("parses learningRate and goldfishLoss on baseSchema and normalizes empty training to undefined", async () => {
    const base = await defaultTasks.titanic.getTask();

    const parsedWithTraining = TrainingInformation.baseSchema.parse({
      ...base.trainingInformation,
      training: {
        learningRate: 0.005,
        goldfishLoss: { enabled: true },
      },
    });
    expect(parsedWithTraining.training).toEqual({
      learningRate: 0.005,
      goldfishLoss: { enabled: true, k: 4, h: 13 },
    });

    const parsedEmpty = TrainingInformation.baseSchema.parse({
      ...base.trainingInformation,
      training: {},
    });
    expect(parsedEmpty.training).toBeUndefined();

    expect(() =>
      TrainingInformation.baseSchema.parse({
        ...base.trainingInformation,
        training: { unknownField: true },
      }),
    ).toThrow();
  });
});
