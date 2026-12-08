import { describe, expect, it } from "vitest";
import { enumerate, gather, split } from "#utils/async_iterator";

// Array.fromAsync not yet widely used (2024)
async function arrayFromAsync<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const ret: T[] = [];
  for await (const e of iter) ret.push(e);
  return ret;
}

describe("gather", () => {
  it("returns generator value", async () => {
    const [yielded, returned] = await gather(
      // eslint-disable-next-line @typescript-eslint/require-await
      (async function* () {
        yield "yield";
        return "return";
      })(),
    );

    expect(yielded.toArray()).to.have.same.ordered.members(["yield"]);
    expect(returned).to.equals("return");
  });
});

describe("split", () => {
  it("returns both iterator and return value", async () => {
    const [gen, ret] = split(
      // eslint-disable-next-line @typescript-eslint/require-await
      (async function* () {
        yield "yield";
        return "return";
      })(),
    );

    expect(await arrayFromAsync(gen)).to.have.same.ordered.members(["yield"]);
    expect(await ret).to.equals("return");
  });

  it("throws returned when iterator throws", async () => {
    const [gen, ret] = split(
      // eslint-disable-next-line @typescript-eslint/require-await
      (async function* () {
        throw new Error();
      })(),
    );

    await expect(async () => {
      for await (const _ of gen);
    }).rejects.toThrow();
    await expect(ret).rejects.toThrow();
  });

  it("closes the underlying generator on early break", async () => {
    let finalized = false;
    const [gen, ret] = split(
      // eslint-disable-next-line @typescript-eslint/require-await
      (async function* () {
        try {
          yield "first";
          yield "second";
          return "done";
        } finally {
          finalized = true;
        }
      })(),
    );

    for await (const value of gen) {
      expect(value).toBe("first");
      break;
    }

    expect(finalized).toBe(true);
    await expect(ret).rejects.toThrow(/iterator closed before returning/);
  });
});

describe("enumerate", () => {
  it("closes the underlying generator on early break", async () => {
    let finalized = false;
    const enumerated = enumerate(
      // eslint-disable-next-line @typescript-eslint/require-await
      (async function* () {
        try {
          yield "first";
          yield "second";
        } finally {
          finalized = true;
        }
      })(),
    );

    for await (const [index, value] of enumerated) {
      expect([index, value]).toEqual([0, "first"]);
      break;
    }

    expect(finalized).toBe(true);
  });
});
