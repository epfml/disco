import { describe, expect, it } from "vitest";
import { List } from "immutable";
import { preprocess, preprocessWithoutLabel } from "#processing/processing";
import type { ColumnInfo, ColumnStats } from "#processing/tabular";
import type { Task } from "#task/index";
import { Dataset } from "#dataset/index";

async function arrayFromAsync<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const ret: T[] = [];
  for await (const e of iter) ret.push(e);
  return ret;
}

// helper function to create tabular task for testing
function tabularTask(
  columnsInfo: ColumnInfo[],
  outputColumnName: string,
): Task<"tabular", "local"> {
  return {
    id: "task",
    dataType: "tabular",
    displayInformation: {
      title: "",
      summary: { preview: "", overview: "" },
    },
    trainingInformation: {
      tensorBackend: "tfjs",
      scheme: "local",
      aggregationStrategy: "mean",
      epochs: 1,
      roundDuration: 1,
      batchSize: 1,
      validationSplit: 0,
      columnsInfo,
      outputColumnName,
    },
  };
}

// helper constants for testing "preprocess"
const numerical = (
  name: string,
  missing: ColumnInfo["preprocessConfig"]["missing"] = { handling: "raise" },
): ColumnInfo => ({
  name,
  categories: [],
  preprocessConfig: { missing, scaling: "none" },
});
const label = (name: string, categories: string[]): ColumnInfo => ({
  name,
  categories,
  preprocessConfig: {
    missing: { handling: "raise" },
    encoding: { method: "one-hot" },
  },
});

describe("preprocess text data", () => {
  it("drops incomplete text windows", async () => {
    const task = {
      id: "task",
      dataType: "text",
      displayInformation: {
        title: "",
        summary: { preview: "", overview: "" },
      },
      trainingInformation: {
        tensorBackend: "gpt",
        scheme: "local",
        aggregationStrategy: "mean",
        epochs: 1,
        roundDuration: 1,
        batchSize: 2,
        validationSplit: 0,
        contextLength: 4,
        tokenizer: {
          tokenize: () => [0, 1, 2, 3, 4, 5, 6],
        },
      },
    } as unknown as Task<"text", "local">;

    const dataset = new Dataset(["ignored"]);
    const preprocessed = await arrayFromAsync(preprocess(task, dataset));

    expect(preprocessed.map(([tokens]) => tokens.size)).to.deep.equal([4]);
  });
});

describe("preprocess tabular data", () => {
  it("throws on missing column in tabular", async () => {
    const task = tabularTask(
      [numerical("a"), numerical("b"), label("c", ["3", "0"])],
      "c",
    );
    const dataset = new Dataset([
      { a: "1", b: "2", c: "3" },
      { a: "4", b: "5" },
    ]);

    await expect(arrayFromAsync(preprocess(task, dataset))).rejects.toThrow(
      /c not found in row/,
    );
  });

  it("throws on missing label in tabular", async () => {
    const task = tabularTask([numerical("a"), label("c", ["0", "1"])], "c");

    await expect(
      arrayFromAsync(preprocess(task, new Dataset([{ a: "1", c: "" }]))),
    ).rejects.toThrow(/missing value in column "c"/);
  });

  it("encodes tabular features and the label category index", async () => {
    const task = tabularTask([numerical("a"), label("c", ["3", "0"])], "c");

    const preprocessed = await arrayFromAsync(
      preprocess(task, new Dataset([{ a: "1", c: "3" }])),
    );

    expect(preprocessed).to.deep.equal([[List([1]), 0]]);
  });

  it("drops a row with a missing delete-row column", async () => {
    const task = tabularTask(
      [
        numerical("a"),
        numerical("note", { handling: "delete-row" }),
        label("c", ["0", "1"]),
      ],
      "c",
    );
    const dataset = new Dataset([
      { a: "1", note: "", c: "0" },
      { a: "4", note: "1", c: "1" },
    ]);

    const preprocessed = await arrayFromAsync(preprocess(task, dataset));

    expect(preprocessed).to.deep.equal([[List([4, 1]), 1]]);
  });

  it("drops a row with a missing delete-row column when preprocessing without a label", async () => {
    const task = tabularTask(
      [
        numerical("a"),
        numerical("note", { handling: "delete-row" }),
        label("c", ["0", "1"]),
      ],
      "c",
    );
    const dataset = new Dataset([
      { a: "1", note: "", c: "0" },
      { a: "4", note: "1", c: "1" },
    ]);

    const preprocessed = await arrayFromAsync(
      preprocessWithoutLabel(task, dataset),
    );

    expect(preprocessed).to.deep.equal([List([4, 1])]);
  });
});