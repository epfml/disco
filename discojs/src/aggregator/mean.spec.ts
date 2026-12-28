import * as tf from "@tensorflow/tfjs";
import { Set } from "immutable";
import { describe, expect, it } from "vitest";
import { WeightsContainer } from "#weights/index";
import { MeanAggregator } from "#aggregator/mean";

async function WSIntoArrays(ws: WeightsContainer): Promise<number[][]> {
  return (await Promise.all(ws.weights.map(async (w) => await w.data()))).map(
    (arr) => [...arr],
  );
}

/** Mean aggregator weighting by samples, waiting for the contributions of two clients. */
function weightedAggregator(): MeanAggregator {
  const aggregator = new MeanAggregator(0, 1, "relative", true);
  aggregator.setNodes(Set.of("client 1", "client 2"));
  return aggregator;
}

describe("mean aggregator", () => {
  it("updates only within round cutoff", async () => {
    const aggregator = new MeanAggregator(1, 1, "relative"); // use a round cutoff of 1
    aggregator.setNodes(Set.of("client 1"));

    // round 0
    expect(aggregator.round).to.equal(0);
    expect(aggregator.isValidContribution("client 1", 0)).to.be.true;
    const client1Round0Promise = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([1]), 0);
    expect(await WeightsContainer.of([1]).equals(await client1Round0Promise)).to
      .be.true;
    expect(aggregator.round).to.equal(1);

    // round 1
    aggregator.registerNode("client 2");
    expect(aggregator.isValidContribution("client 2", 0)).to.be.true; // round 0 should be within the cutoff
    aggregator.add("client 1", WeightsContainer.of([1]), 1);
    const client2Round0Promise = aggregator.getPromiseForAggregation();
    aggregator.add("client 2", WeightsContainer.of([2]), 0);
    expect(await WeightsContainer.of([1.5]).equals(await client2Round0Promise))
      .to.be.true;
    expect(aggregator.round).to.equal(2);

    // round 2
    aggregator.registerNode("client 3");
    expect(aggregator.isValidContribution("client 3", 0)).to.be.false; // round 0 is now out of the cutoff
    expect(aggregator.isValidContribution("client 3", 1)).to.be.true;
    aggregator.add("client 1", WeightsContainer.of([1]), 2);
    aggregator.add("client 2", WeightsContainer.of([1]), 2);
    const client3Round2Promise = aggregator.getPromiseForAggregation();
    aggregator.add("client 3", WeightsContainer.of([4]), 1);
    expect(await WeightsContainer.of([2]).equals(await client3Round2Promise)).to
      .be.true;
    expect(aggregator.round).to.equal(3);
  });

  it("returns the mean of the weights", async () => {
    const aggregator = new MeanAggregator(0, 2, "absolute");
    const [id1, id2] = ["client 1", "client 2"];

    aggregator.setNodes(Set.of(id1, id2));

    const results = new Promise<WeightsContainer>((resolve) =>
      aggregator.once("aggregation", resolve),
    );

    const result1 = aggregator.getPromiseForAggregation();
    aggregator.add(id1, WeightsContainer.of([0], [1]), 0);
    const result2 = aggregator.getPromiseForAggregation();
    aggregator.add(id2, WeightsContainer.of([2], [3]), 0);
    expect(await (await result1).equals(await result2)).to.be.true;

    expect(await WSIntoArrays(await results)).to.deep.equal([[1], [2]]);
  });

  it("aggregation leaves no dangling tensors", async () => {
    const baseline = tf.memory().numTensors;

    const aggregator = new MeanAggregator(0, 2, "absolute");
    const [id1, id2] = ["client 1", "client 2"];
    aggregator.setNodes(Set.of(id1, id2));

    const contribution1 = WeightsContainer.of([0], [1]);
    const contribution2 = WeightsContainer.of([2], [3]);

    const result = aggregator.getPromiseForAggregation();
    aggregator.add(id1, contribution1, 0);
    aggregator.add(id2, contribution2, 0);
    expect(await WSIntoArrays(await result)).to.deep.equal([[1], [2]]);

    // the aggregator clones contributions on add and disposes the clones when
    // aggregating; only the caller-owned inputs and the result should remain
    contribution1.dispose();
    contribution2.dispose();
    (await result).dispose();
    expect(tf.memory().numTensors).to.equal(baseline);
  });

  it("ignores the number of samples when not weighting by them", async () => {
    const aggregator = new MeanAggregator(0, 1, "relative");
    aggregator.setNodes(Set.of("client 1", "client 2"));

    const result = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([0]), 0, 0, {
      nbSamples: 1,
    });
    aggregator.add("client 2", WeightsContainer.of([4]), 0, 0, {
      nbSamples: 3,
    });

    expect(await WSIntoArrays(await result)).to.deep.equal([[2]]);
  });

  // 1 and 3 samples give shares of 0.25 and 0.75, which float32 represents exactly
  it("weights contributions by their number of samples when asked to", async () => {
    const aggregator = weightedAggregator();

    const result = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([0], [8]), 0, 0, {
      nbSamples: 1,
    });
    aggregator.add("client 2", WeightsContainer.of([4], [0]), 0, 0, {
      nbSamples: 3,
    });

    expect(await WSIntoArrays(await result)).to.deep.equal([[3], [2]]);
  });

  it("uses the latest number of samples of a node updating its contribution", async () => {
    const aggregator = weightedAggregator();

    const result = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([0]), 0, 0, {
      nbSamples: 100,
    });
    aggregator.add("client 1", WeightsContainer.of([0]), 0, 0, {
      nbSamples: 1,
    });
    aggregator.add("client 2", WeightsContainer.of([4]), 0, 0, {
      nbSamples: 3,
    });

    expect(await WSIntoArrays(await result)).to.deep.equal([[3]]);
  });

  it("doesn't reuse the number of samples of a previous round", async () => {
    const aggregator = weightedAggregator();

    aggregator.add("client 1", WeightsContainer.of([0]), 0, 0, {
      nbSamples: 100,
    });
    aggregator.add("client 2", WeightsContainer.of([4]), 0, 0, {
      nbSamples: 1,
    });
    expect(aggregator.round).to.equal(1);

    const result = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", WeightsContainer.of([0]), 1, 0, {
      nbSamples: 1,
    });
    aggregator.add("client 2", WeightsContainer.of([4]), 1, 0, {
      nbSamples: 3,
    });

    expect(await WSIntoArrays(await result)).to.deep.equal([[3]]);
  });

  it("rejects contributions without a positive integer number of samples when weighting by them", () => {
    const aggregator = weightedAggregator();
    const contribution = WeightsContainer.of([0]);

    expect(() => aggregator.add("client 1", contribution, 0)).to.throw();
    // MAX_SAFE_INTEGER=2**53-1, 2**53 is too large
    for (const nbSamples of [0, -1, 1.5, NaN, Infinity, 2 ** 53])
      expect(() =>
        aggregator.add("client 1", contribution, 0, 0, {
          nbSamples,
        }),
      ).to.throw();
  });

  it("weighted aggregation leaves no active tensors", async () => {
    const baseline = tf.memory().numTensors;

    const aggregator = weightedAggregator();
    const contribution1 = WeightsContainer.of([0], [8]);
    const contribution2 = WeightsContainer.of([4], [0]);

    const result = aggregator.getPromiseForAggregation();
    aggregator.add("client 1", contribution1, 0, 0, {
      nbSamples: 1,
    });
    aggregator.add("client 2", contribution2, 0, 0, {
      nbSamples: 3,
    });

    contribution1.dispose();
    contribution2.dispose();
    (await result).dispose();
    expect(tf.memory().numTensors).to.equal(baseline);
  });

  it("waits for 100% of the contributions by default", async () => {
    const aggregator = new MeanAggregator();
    const [id1, id2] = ["client 1", "client 2"];

    aggregator.setNodes(Set.of(id1, id2));

    const result1 = aggregator.getPromiseForAggregation();
    aggregator.add(id1, WeightsContainer.of([0], [1]), 0);
    // Make sure that the aggregation isn't triggered
    expect(aggregator.round).equals(0);

    aggregator.registerNode(id2);
    const result2 = aggregator.getPromiseForAggregation();
    aggregator.add(id2, WeightsContainer.of([2], [3]), 0);
    expect(await (await result1).equals(await result2)).to.be.true;
    expect(aggregator.round).equals(1); // round should be one now
  });

  it("can wait for an absolute number of contributions", async () => {
    const aggregator = new MeanAggregator(0, 1, "absolute");
    const [id1, id2] = ["client 1", "client 2"];
    aggregator.setNodes(Set.of(id1, id2)); // register two clients

    // should aggregate with only one contribution
    const result = aggregator.getPromiseForAggregation();
    aggregator.add(id1, WeightsContainer.of([0], [1]), 0);
    expect(await WSIntoArrays(await result)).to.deep.equal([[0], [1]]);
  });

  it("can wait for an relative number of contributions", async () => {
    const aggregator = new MeanAggregator(0, 0.5, "relative");
    const [id1, id2] = ["client 1", "client 2"];
    aggregator.setNodes(Set.of(id1, id2)); // register two clients

    // should aggregate with only 50% of the contribution (1 contribution)
    const result = aggregator.getPromiseForAggregation();
    aggregator.add(id1, WeightsContainer.of([0], [1]), 0);
    expect(await WSIntoArrays(await result)).to.deep.equal([[0], [1]]);
  });

  it("doesn't aggregate when not enough participants", async () => {
    const aggregator = new MeanAggregator(0, 1, "absolute"); // only wait for a single participant
    aggregator.minNbOfParticipants = 2; // However the task can specify another minimum number, here 2
    const [id1, id2] = ["client 1", "client 2"];
    aggregator.setNodes(Set.of(id1));

    const result1 = aggregator.getPromiseForAggregation();
    aggregator.add(id1, WeightsContainer.of([0], [1]), 0);
    // Make sure that the aggregation isn't triggered
    expect(aggregator.round).equals(0);

    aggregator.registerNode(id2);
    const result2 = aggregator.getPromiseForAggregation();
    aggregator.add(id2, WeightsContainer.of([2], [3]), 0);
    expect(await (await result1).equals(await result2)).to.be.true;
    expect(aggregator.round).equals(1);
  });

  it("omits metadata when not weighting by samples even if nbSamples is provided", () => {
    const aggregator = new MeanAggregator(0, 1, "relative", false);
    expect(aggregator.makeMetadata({ nbSamples: 42 })).to.be.undefined;
    expect(aggregator.makeMetadata()).to.be.undefined;
  });

  it("builds validated metadata when weighting by samples", () => {
    const aggregator = weightedAggregator();
    expect(aggregator.makeMetadata({ nbSamples: 42 })).to.deep.equal({
      nbSamples: 42,
    });
    expect(() => aggregator.makeMetadata()).to.throw();
    expect(() => aggregator.makeMetadata({ nbSamples: 0 })).to.throw();
  });
});
