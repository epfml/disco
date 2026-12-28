import { Map } from "immutable";

import type { WeightsContainer } from "#weights/index";
import type { NodeID } from "#client/types";
import { avg as computeAvg, weightedAvg } from "#weights/index";

import { AggregationStep } from "#aggregator/aggregator";
import type { AggregationMetadata, RoundStats } from "#aggregator/metadata";
import { meanAggregationMetadataSchema } from "#aggregator/metadata";
import type { ThresholdType } from "#aggregator/multiround";
import { MultiRoundAggregator } from "#aggregator/multiround";

/**
 * Mean aggregator whose aggregation step consists in computing the mean of the received weights.
 * This aggregator extends MultiRoundAggregator while only performing a single round
 *
 */
export class MeanAggregator extends MultiRoundAggregator {
  /**
   * Whether to weight contributions by the number of samples
   */
  readonly #weightBySamples: boolean;
  /**
   * Number of samples each node trained on
   */
  private nbSamples: Map<NodeID, number> = Map();

  /**
   * Create a mean aggregator that averages all weight updates received when a specified threshold is met.
   * By default, initializes an aggregator that waits for 100% of the nodes' contributions and that
   * only accepts contributions from the current round (drops contributions from previous rounds).
   *
   * @param weightBySamples (default: false) If true, each contribution counts proportionally to the
   * number of samples its node trained on, otherwise every contribution counts the same
   */
  constructor(
    roundCutoff = 0,
    threshold = 1,
    thresholdType?: ThresholdType,
    weightBySamples = false,
  ) {
    super(roundCutoff, threshold, thresholdType);
    this.#weightBySamples = weightBySamples;
  }

  override _add(
    nodeId: NodeID,
    contribution: WeightsContainer,
    _communicationRound?: number,
    metadata?: AggregationMetadata,
  ): void {
    if (this.#weightBySamples) {
      const parsed = meanAggregationMetadataSchema.safeParse(metadata);
      if (!parsed.success) {
        throw new Error(
          `weighted mean aggregation requires mean metadata with a positive safe integer nbSamples`,
        );
      }
      this.nbSamples = this.nbSamples.set(nodeId, parsed.data.nbSamples);
    }

    const previous = this.contributions.getIn([0, nodeId]) as
      | WeightsContainer
      | undefined;
    this.log(
      this.contributions.hasIn([0, nodeId])
        ? AggregationStep.UPDATE
        : AggregationStep.ADD,
      nodeId,
    );
    if (previous !== undefined) previous.dispose();
    this.contributions = this.contributions.setIn(
      [0, nodeId],
      contribution.map((weight) => weight.clone()),
    );
  }

  override aggregate(): WeightsContainer {
    const currentContributions = this.contributions.get(0);
    if (!currentContributions)
      throw new Error("aggregating without any contribution");

    this.log(AggregationStep.AGGREGATE);

    const contributions = Array.from(currentContributions.values());
    const result = this.#weightBySamples
      ? weightedAvg(contributions, this.nbSamplesOf(currentContributions))
      : computeAvg(contributions);
    contributions.forEach((contribution) => contribution.dispose());
    // We should reset the number of samples for the next round
    this.nbSamples = Map();
    return result;
  }

  /** Returns the number of samples with each contribution, in the same order. */
  private nbSamplesOf(contributions: Map<NodeID, WeightsContainer>): number[] {
    return Array.from(contributions.keys()).map((nodeId) => {
      const nbSamples = this.nbSamples.get(nodeId);
      if (nbSamples === undefined)
        throw new Error(`missing number of samples of node ${nodeId}`);
      return nbSamples;
    });
  }

  override makePayloads(
    weights: WeightsContainer,
  ): Map<NodeID, WeightsContainer> {
    // Communicate our local weights to every other node, be it a peer or a server
    return this.nodes.toMap().map(() => weights.clone());
  }

  override makeMetadata(stats?: RoundStats): AggregationMetadata | undefined {
    if (!this.#weightBySamples) return undefined;
    return meanAggregationMetadataSchema.parse({
      nbSamples: stats?.nbSamples,
    });
  }

  override get weightBySamples(): boolean {
    return this.#weightBySamples;
  }
}
