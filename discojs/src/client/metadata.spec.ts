import { describe, expect, it } from "vitest";

import { roundMetadataSchema } from "#client/metadata";

describe("roundMetadataSchema", () => {
  it("accepts an empty metadata object", () => {
    expect(roundMetadataSchema.parse({})).to.deep.equal({});
  });

  it("accepts valid weighted mean aggregation metadata", () => {
    const metadata = {
      aggregation: { strategy: "mean" as const, nbSamples: 42 },
    };
    expect(roundMetadataSchema.parse(metadata)).to.deep.equal(metadata);
  });

  it("rejects unknown top-level or aggregation keys", () => {
    expect(() => roundMetadataSchema.parse({ unknown: true })).to.throw();
    expect(() =>
      roundMetadataSchema.parse({
        aggregation: { strategy: "mean", nbSamples: 10, extra: 1 },
      }),
    ).to.throw();
  });

  it("rejects unknown aggregation strategies", () => {
    expect(() =>
      roundMetadataSchema.parse({
        aggregation: { strategy: "byzantine", nbSamples: 10 },
      }),
    ).to.throw();
  });

  it("rejects non-positive, non-integer, or unsafe nbSamples", () => {
    // MAX_SAFE_INTEGER = 2**53 - 1, so 2**53 is not a safe integer
    for (const nbSamples of [0, -1, 1.5, NaN, Infinity, 2 ** 53]) {
      expect(() =>
        roundMetadataSchema.parse({
          aggregation: { strategy: "mean", nbSamples },
        }),
      ).to.throw();
    }
  });
});
