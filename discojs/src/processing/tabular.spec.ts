import { describe, expect, it } from "vitest";

import { Dataset } from "#dataset/index";

import {
  computeColumnStats,
  isMissingValue,
  preprocessRow,
  shouldBeDeletedRow,
  type ColumnInfo,
  type ColumnStats,
} from "#processing/tabular";

// helper function to create column stats for tests
function columnStats(partial: Partial<ColumnStats> = {}): ColumnStats {
  return {
    means: {},
    stds: {},
    mins: {},
    maxs: {},
    maxAbs: {},
    modes: {},
    ...partial,
  };
}

// helper constants for testing "preprocessRow" and "computeColumnStats"
const ageStats = columnStats({ means: { age: 30 }, stds: { age: 10 } });
const age: ColumnInfo = {
  name: "age",
  categories: [],
  preprocessConfig: {
    missing: { handling: "raise" },
    scaling: "standardization",
  },
};
const sex: ColumnInfo = {
  name: "sex",
  categories: ["male", "female"],
  preprocessConfig: {
    missing: { handling: "raise" },
    encoding: { method: "one-hot" },
  },
};
const survived: ColumnInfo = {
  name: "survived",
  categories: ["0", "1"],
  preprocessConfig: {
    missing: { handling: "raise" },
    encoding: { method: "one-hot" },
  },
};

// test "isMissingValue" as key function for preprocessing step: missing value handling
describe("isMissingValue", () => {
  it("considers absent, blank and NaN cells as missing", () => {
    for (const raw of [undefined, "", "  ", "NaN", "nan", " NAN "])
      expect(isMissingValue(raw), `${raw}`).to.be.true;
  });

  it("considers other cells as present", () => {
    for (const raw of ["0", "1.5", "male", "Missing"])
      expect(isMissingValue(raw), raw).to.be.false;
  });
});

// test "shouldBeDeletedRow" as key function for "delete-row" missing handling method
describe("shouldBeDeletedRow", () => {
  it("throws when the column name list is empty", () => {
    expect(() => shouldBeDeletedRow({ age: "" }, [])).toThrow(
      /no columns with 'delete-row' missing handling method/,
    );
  });

  it("returns true when a listed column is missing", () => {
    expect(shouldBeDeletedRow({ age: "", note: "1" }, ["age"])).to.be.true;
  });

  it("returns false when the missing cell is not in a listed column", () => {
    expect(shouldBeDeletedRow({ age: "", note: "1" }, ["note"])).to.be.false;
  });
});

// test preprocessing of a single row, ensuring execution of complete preprocessing pipeline
describe("preprocessRow", () => {
  it("standardizes numerical and one-hot encodes categorical columns", () => {
    expect(
      preprocessRow(
        { age: "40", sex: "female", survived: "1" },
        [age, sex, survived],
        "survived",
        ageStats,
      ),
    ).to.deep.equal([1, 0, 1]);
  });

  it("leaves a numerical column unchanged when scaling is none", () => {
    const plain: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: { missing: { handling: "raise" }, scaling: "none" },
    };
    expect(preprocessRow({ age: "40" }, [plain], "other")).to.deep.equal([40]);
  });

  it("leaves a scaled column unchanged when no statistics were fitted", () => {
    const minMax: ColumnInfo = {
      ...age,
      preprocessConfig: { missing: { handling: "raise" }, scaling: "min-max" },
    };
    const maxAbs: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "max-absolute",
      },
    };

    expect(preprocessRow({ age: "40" }, [age], "other")).to.deep.equal([40]);
    expect(preprocessRow({ age: "40" }, [minMax], "other")).to.deep.equal([40]);
    expect(preprocessRow({ age: "40" }, [maxAbs], "other")).to.deep.equal([40]);
  });

  it("throws when fitted statistics omit a scaled column", () => {
    const minMax: ColumnInfo = {
      ...age,
      preprocessConfig: { missing: { handling: "raise" }, scaling: "min-max" },
    };
    const maxAbs: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "max-absolute",
      },
    };
    const empty = columnStats();

    expect(() => preprocessRow({ age: "40" }, [age], "other", empty)).to.throw(
      /standardization statistics are not defined/,
    );
    expect(() =>
      preprocessRow({ age: "40" }, [minMax], "other", empty),
    ).to.throw(/min-max statistics are not defined/);
    expect(() =>
      preprocessRow({ age: "40" }, [maxAbs], "other", empty),
    ).to.throw(/max-absolute statistic is not defined/);
  });

  it("scales by min-max and max absolute value", () => {
    const minMax: ColumnInfo = {
      ...age,
      preprocessConfig: { missing: { handling: "raise" }, scaling: "min-max" },
    };
    const maxAbs: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "max-absolute",
      },
    };

    expect(
      preprocessRow(
        { age: "20" },
        [minMax],
        "other",
        columnStats({ mins: { age: 0 }, maxs: { age: 40 } }),
      ),
    ).to.deep.equal([0.5]);
    expect(
      preprocessRow(
        { age: "-10" },
        [maxAbs],
        "other",
        columnStats({ maxAbs: { age: 20 } }),
      ),
    ).to.deep.equal([-0.5]);
  });

  it("returns zero when a scaling divisor is zero", () => {
    const minMax: ColumnInfo = {
      ...age,
      preprocessConfig: { missing: { handling: "raise" }, scaling: "min-max" },
    };
    const maxAbs: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "max-absolute",
      },
    };

    expect(
      preprocessRow(
        { age: "4" },
        [age],
        "other",
        columnStats({ means: { age: 4 }, stds: { age: 0 } }),
      ),
    ).to.deep.equal([0]);
    expect(
      preprocessRow(
        { age: "4" },
        [minMax],
        "other",
        columnStats({ mins: { age: 4 }, maxs: { age: 4 } }),
      ),
    ).to.deep.equal([0]);
    expect(
      preprocessRow(
        { age: "4" },
        [maxAbs],
        "other",
        columnStats({ maxAbs: { age: 0 } }),
      ),
    ).to.deep.equal([0]);
  });

  it("imputes a numerical constant and the training mean", () => {
    const constant: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "impute", strategy: "constant", value: 7 },
        scaling: "none",
      },
    };
    const mean: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mean" },
        scaling: "none",
      },
    };

    expect(preprocessRow({ age: "" }, [constant], "other")).to.deep.equal([7]);
    expect(
      preprocessRow(
        { age: "NaN" },
        [mean],
        "other",
        columnStats({ means: { age: 12 } }),
      ),
    ).to.deep.equal([12]);
  });

  it("imputes the mode of a categorical column", () => {
    const column: ColumnInfo = {
      ...sex,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mode" },
        encoding: { method: "one-hot" },
      },
    };
    expect(
      preprocessRow(
        { sex: "" },
        [column],
        "other",
        columnStats({ modes: { sex: "female" } }),
      ),
    ).to.deep.equal([0, 1]);
  });

  it("hashes a category into a fixed bin", () => {
    const column: ColumnInfo = {
      name: "sex",
      categories: ["male", "female"],
      preprocessConfig: {
        missing: { handling: "raise" },
        encoding: { method: "hash", binCount: 4 },
      },
    };
    const first = preprocessRow({ sex: "female" }, [column], "other");
    const second = preprocessRow({ sex: "female" }, [column], "other");

    expect(first).to.deep.equal([0, 0, 0, 1]);
    expect(second).to.deep.equal(first);
    expect(first.reduce((sum, bit) => sum + bit, 0)).to.equal(1);
    expect(first).to.have.length(4);
  });

  // TODO: add further tests for hash encoding, e.g., "different categories should be hashed to different bins", "deterministic behavior: same input column should always produce the same column"

  it("imputes a categorical constant", () => {
    const column: ColumnInfo = {
      ...sex,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "constant", value: "female" },
        encoding: { method: "one-hot" },
      },
    };

    expect(preprocessRow({ sex: "" }, [column], "other")).to.deep.equal([0, 1]);
  });

  it("imputes the mean before standardizing", () => {
    const column: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mean" },
        scaling: "standardization",
      },
    };

    expect(
      preprocessRow({ age: "" }, [column], "other", ageStats),
    ).to.deep.equal([0]);
    expect(
      preprocessRow({ age: "40" }, [column], "other", ageStats),
    ).to.deep.equal([1]);
  });

  it("throws when a delete-row cell reaches preprocessing", () => {
    const column: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "delete-row" },
        scaling: "none",
      },
    };

    expect(() => preprocessRow({ age: "" }, [column], "other")).to.throw(
      /should have been removed/,
    );
  });

  it("throws when scaling is not configured", () => {
    const column: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: { missing: { handling: "raise" } },
    };

    expect(() => preprocessRow({ age: "4" }, [column], "other")).to.throw(
      /scaling is not defined/,
    );
  });

  it("throws when encoding is not configured", () => {
    const column: ColumnInfo = {
      name: "sex",
      categories: ["male", "female"],
      preprocessConfig: { missing: { handling: "raise" } },
    };

    expect(() => preprocessRow({ sex: "male" }, [column], "other")).to.throw(
      /encoding is not defined/,
    );
  });

  it("throws when the mean used for imputation is missing", () => {
    const column: ColumnInfo = {
      ...age,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mean" },
        scaling: "none",
      },
    };

    expect(() =>
      preprocessRow({ age: "" }, [column], "other", columnStats()),
    ).to.throw(/imputation with mean failed/);
  });

  it("throws when the mode used for imputation is missing", () => {
    const column: ColumnInfo = {
      ...sex,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mode" },
        encoding: { method: "one-hot" },
      },
    };

    expect(() =>
      preprocessRow({ sex: "" }, [column], "other", columnStats()),
    ).to.throw(/mode is not defined/);
  });

  it("throws on a missing value when none are allowed", () => {
    expect(() => preprocessRow({ age: "" }, [age], "other")).to.throw(
      /missing value in column "age"/,
    );
  });

  it("throws on a category outside the declared list", () => {
    expect(() => preprocessRow({ sex: "other" }, [sex], "survived")).to.throw(
      /not a valid category/,
    );
  });
});

// test computing column statistics for preprocessing
describe("computeColumnStats", () => {
  it("computes mean and standard deviation", async () => {
    const column: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "standardization",
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ age: "1" }, { age: "2" }, { age: "3" }]),
      [column],
      "label",
    );

    expect(fitted.means.age).to.equal(2);
    expect(fitted.stds.age).to.be.closeTo(Math.sqrt(2 / 3), 1e-12);
  });

  it("computes mean without standard deviation", async () => {
    const column: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mean" },
        scaling: "none",
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ age: "2" }, { age: "" }, { age: "4" }]),
      [column],
      "label",
    );

    expect(fitted).to.deep.equal(columnStats({ means: { age: 3 } }));
  });

  it("computes mean without double computation due to selection of mean imputation and standardization", async () => {
    const column: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mean" },
        scaling: "standardization",
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ age: "2" }, { age: "" }, { age: "4" }]),
      [column],
      "label",
    );

    expect(fitted).to.deep.equal(
      columnStats({ means: { age: 3 }, stds: { age: 1 } }),
    );
  });

  it("computes maximum absolute value", async () => {
    const column: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "max-absolute",
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ age: "-2" }, { age: "4" }]),
      [column],
      "label",
    );

    expect(fitted).to.deep.equal(columnStats({ maxAbs: { age: 4 } }));
  });

  it("computes mode from given categories", async () => {
    const column: ColumnInfo = {
      ...sex,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mode" },
        encoding: { method: "one-hot" },
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ sex: "male" }, { sex: "female" }, { sex: "female" }]),
      [column],
      "survived",
    );

    expect(fitted).to.deep.equal(columnStats({ modes: { sex: "female" } }));
  });

  it("computes mode fails if categories outside the declared list", async () => {
    const column: ColumnInfo = {
      ...sex,
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mode" },
        encoding: { method: "one-hot" },
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ sex: "other" }, { sex: "female" }, { sex: "other" }]),
      [column],
      "survived",
    );

    expect(fitted).to.deep.equal(columnStats({ modes: { sex: "female" } }));
    await expect(
      computeColumnStats(
        new Dataset([{ sex: "other" }, { sex: "other" }]),
        [column],
        "survived",
      ),
    ).rejects.toThrow(/no observed values/);
  });

  it("computes mode in case of tie", async () => {
    const column: ColumnInfo = {
      name: "bin",
      categories: ["10", "2"],
      preprocessConfig: {
        missing: { handling: "impute", strategy: "mode" },
        encoding: { method: "one-hot" },
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([{ bin: "2" }, { bin: "10" }]), //tie between "10" and "2"
      [column],
      "label",
    );

    expect(fitted).to.deep.equal(columnStats({ modes: { bin: "10" } })); // "10" is the mode since it is first in column.categories
  });

  it("missing value handling: ignores rows with missing values in columns with 'delete-row' missing handling method", async () => {
    const kept: ColumnInfo = {
      name: "age",
      categories: [],
      preprocessConfig: {
        missing: { handling: "raise" },
        scaling: "min-max",
      },
    };
    const drop: ColumnInfo = {
      name: "note",
      categories: [],
      preprocessConfig: {
        missing: { handling: "delete-row" },
        scaling: "none",
      },
    };
    const fitted = await computeColumnStats(
      new Dataset([
        { age: "10", note: "" },
        { age: "0", note: "1" },
        { age: "4", note: "1" },
      ]),
      [kept, drop],
      "label",
    );

    expect(fitted).to.deep.equal(
      columnStats({ mins: { age: 0 }, maxs: { age: 4 } }),
    );
  });

  it("missing value handling: throws when column has no values at all", async () => {
    await expect(
      computeColumnStats(new Dataset([{ age: "" }]), [age], "survived"),
    ).rejects.toThrow(/no observed values/);
  });
});
