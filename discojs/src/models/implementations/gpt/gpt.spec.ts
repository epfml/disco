import { List } from "immutable";
import * as tf from "@tensorflow/tfjs";
import { describe, expect, it } from "vitest";

import type { DataFormat } from "#types/index";
import { Dataset } from "#dataset/index";
import type { HookContext, TrainingHook } from "#models/model";
import { Tokenizer } from "#models/tokenizer";
import { GPT } from "#models/implementations/gpt/index";
import * as async_iterator from "#utils/async_iterator";

describe("gpt-tfjs", () => {
  it("can overfit one sentence", { timeout: 100_000 }, async () => {
    const tokenizer = await Tokenizer.from_pretrained("Xenova/gpt2");

    const data = "Lorem ipsum dolor sit";
    const dataTokens = tokenizer.tokenize(data);
    const lastToken = dataTokens.last();
    if (lastToken === undefined) throw new Error("no token generated");
    const seed = 42;
    const dataset = new Dataset<DataFormat.ModelEncoded["text"]>([
      [dataTokens.pop(), lastToken],
    ])
      .repeat()
      .batch(8);

    const model = new GPT({
      modelType: "gpt-nano",
      lr: 0.01,
      maxIter: 10,
      evaluateEvery: 50,
      maxEvalBatches: 10,
      contextLength: 8,
      seed,
    });
    for (let i = 0; i < 5; i++)
      for await (const _ of model.train(dataset, undefined));

    const input = "Lorem ipsum dolor";
    const inputTokens = tokenizer.tokenize(data);

    const outputToken = (
      await model.predict(List.of(inputTokens), { seed, doSample: false })
    ).first();
    if (outputToken === undefined) throw new Error("empty prediction");
    const output = tokenizer.decode([outputToken]);

    expect(input + output).equal(data); // Assert that the model completes 'Lorem ipsum dolor' with 'sit'
  });

  it("isolates gradients and applies AdamW weight decay across multiple clients in the same process", async () => {
    const baseline = tf.memory().numTensors;

    const baseOpts = {
      modelType: "gpt-nano" as const,
      lr: 0.01,
      maxIter: 1,
      contextLength: 8,
      residDrop: 0,
      attnDrop: 0,
      embdDrop: 0,
    };

    const gpt1 = new GPT({ ...baseOpts, weightDecay: 0.1 });
    const gpt2 = new GPT({ ...baseOpts, weightDecay: 0.1 });
    const gptNoDecay = new GPT({ ...baseOpts, weightDecay: 0 });

    const initial = gpt1.weights.clone();
    try {
      gpt2.weights = initial;
      gptNoDecay.weights = initial;
    } finally {
      initial.dispose();
    }

    const line = List([1, 2, 3, 4, 5, 6, 7, 8]);
    const dataset = new Dataset([List<[List<number>, number]>([[line, 9]])]);

    try {
      await async_iterator.gather(gpt1.train(dataset));
      await async_iterator.gather(gpt2.train(dataset));
      await async_iterator.gather(gptNoDecay.train(dataset));

      // Both decayed clients must produce identical weights (proves varList isolation
      // and deduplicated variable-name matching on client 2).
      expect(await gpt1.weights.equals(gpt2.weights, 1e-6)).toBe(true);
      expect(await gpt2.weights.equals(gptNoDecay.weights, 1e-7)).toBe(false);
    } finally {
      gpt1.dispose();
      gpt2.dispose();
      gptNoDecay.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("updates learning rate in place without resetting optimizer state and runs hooks with zero tensor leaks", async () => {
    const baseline = tf.memory().numTensors;

    const model = new GPT({
      modelType: "gpt-nano",
      lr: 0.005,
      weightDecay: 0.05,
      maxIter: 2,
      contextLength: 8,
    });
    const line = List([1, 2, 3, 4, 5, 6, 7, 8]);
    const dataset = new Dataset([
      List<[List<number>, number]>([[line, 9]]),
      List<[List<number>, number]>([[line, 10]]),
    ]);

    try {
      const optimizerBefore = model.extract().optimizer;
      await async_iterator.gather(
        model.train(dataset, undefined, { maxBatches: 1 }),
      );
      const stepBaseline = tf.memory().numTensors;

      model.setLearningRate(0.02);
      expect(model.extract().optimizer).toBe(optimizerBefore);
      expect(model.config.lr).toBe(0.02);
      expect(tf.memory().numTensors).toBe(stepBaseline);

      let lossHookCalls = 0;
      const hook: TrainingHook<"text"> = {
        computeLoss: (baseLoss) => {
          lossHookCalls++;
          return baseLoss.mul(1.1).asScalar();
        },
      };
      const ctx: HookContext<"text"> = {
        model,
        clientRound: 0,
        sessionRound: 0,
        getTotalClientRounds: () => Promise.resolve(1),
        epoch: 0,
        batchCount: 1,
        roundStartWeights: () => model.weights,
        roundStartTrainableWeights: () => model.trainableWeights,
      };

      await async_iterator.gather(
        model.train(dataset, undefined, { hooks: [hook], hookContext: ctx }),
      );
      expect(lossHookCalls).toBe(2);
      expect(tf.memory().numTensors).toBe(stepBaseline);
    } finally {
      model.dispose();
      expect(tf.memory().numTensors).toBe(baseline);
    }
  });

  it("frees all its tensors on dispose", () => {
    const baseline = tf.memory().numTensors;

    const model = new GPT({ modelType: "gpt-nano", contextLength: 8 });
    // the shared token embedding and the attention masks must be freed too
    model.dispose();

    expect(tf.memory().numTensors).to.equal(baseline);
  });
});
