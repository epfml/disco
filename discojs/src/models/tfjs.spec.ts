import * as tf from "@tensorflow/tfjs";
import { List } from "immutable";
import { describe, expect, it } from "vitest";

import { Dataset, type Batched } from "#dataset/index";
import { TFJS } from "#models/tfjs";
import { decode, encode } from "#serialization/model";
import type { DataFormat } from "#types/index";

function tabularDataset(): Dataset<
  Batched<DataFormat.ModelEncoded["tabular"]>
> {
  return new Dataset<Batched<DataFormat.ModelEncoded["tabular"]>>([
    List<DataFormat.ModelEncoded["tabular"]>([
      [List([0, 1]), 1],
      [List([1, 0]), 0],
    ]),
  ]);
}

function makeTabularModel(
  loss: string,
  metrics: string[],
  activation?: string,
) {
  const raw = tf.sequential({
    layers: [
      tf.layers.dense({
        inputShape: [2],
        units: 1,
        activation: activation as "sigmoid" | undefined,
      }),
    ],
  });
  raw.compile({ loss, optimizer: "sgd", metrics });
  return new TFJS("tabular", raw);
}

describe("TFJS metrics", () => {
  it("tracks multiple regression metrics during training and evaluation", async () => {
    const model = makeTabularModel("meanSquaredError", ["mae", "mse", "mape"]);
    try {
      const gen = model.train(tabularDataset(), tabularDataset());
      let step = await gen.next();
      while (!step.done) {
        expect(step.value.metrics.keySeq().toSet().toArray().sort()).toEqual([
          "mae",
          "mape",
          "mse",
        ]);
        step = await gen.next();
      }
      expect(
        step.value.training.metrics.keySeq().toSet().toArray().sort(),
      ).toEqual(["mae", "mape", "mse"]);
      expect(
        step.value.validation?.metrics.keySeq().toSet().toArray().sort(),
      ).toEqual(["mae", "mape", "mse"]);
    } finally {
      model.dispose();
    }
  });

  it("supports loss-only models without extra metrics", async () => {
    const model = makeTabularModel("meanSquaredError", []);
    try {
      const gen = model.train(tabularDataset(), tabularDataset());
      let step = await gen.next();
      while (!step.done) {
        expect(step.value.metrics.isEmpty()).toBe(true);
        step = await gen.next();
      }
      expect(step.value.training.metrics.isEmpty()).toBe(true);
      expect(step.value.validation?.metrics.isEmpty()).toBe(true);
    } finally {
      model.dispose();
    }
  });

  it("normalizes TFJS acc and ce aliases and preserves metrics across serialization", async () => {
    const model = makeTabularModel(
      "binaryCrossentropy",
      ["accuracy", "crossentropy"],
      "sigmoid",
    );
    const encoded = await encode(model);
    model.dispose();

    const decoded = await decode(encoded);
    try {
      const result = await (decoded as TFJS<"tabular">).evaluate(
        tabularDataset(),
      );
      expect(result.metrics.keySeq().toSet().toArray().sort()).toEqual([
        "accuracy",
        "crossentropy",
      ]);
    } finally {
      decoded.dispose();
    }
  });

  it("throws when a compiled metric produces NaN", async () => {
    const raw = tf.sequential({
      layers: [tf.layers.dense({ inputShape: [2], units: 1 })],
    });
    raw.compile({
      loss: "meanSquaredError",
      optimizer: "sgd",
      metrics: [() => tf.scalar(Number.NaN)],
    });
    const model = new TFJS("tabular", raw);
    try {
      await expect(model.train(tabularDataset()).next()).rejects.toThrow(
        /training metric .* NaN/,
      );
    } finally {
      model.dispose();
    }
  });
});
