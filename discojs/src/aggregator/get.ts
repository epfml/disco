import type { DataType, Network } from "#types/index";
import type { AggregationConfig, Task } from "#task/index";
import { parseAggregationConfig } from "#task/index";
import type { Aggregator } from "#aggregator/aggregator";
import type { MultiRoundAggregator } from "#aggregator/multiround";
import { MeanAggregator } from "#aggregator/mean";
import { SecureAggregator } from "#aggregator/secure";
import { ByzantineRobustAggregator } from "#aggregator/byzantine";

type MultiRoundOptions = {
  roundCutOff: number;
  threshold: number;
  thresholdType: "relative" | "absolute";
};

type AggregatorOptions = Partial<
  {
    scheme: Task<DataType, Network>["trainingInformation"]["scheme"]; // if undefined, fallback on task.trainingInformation.scheme
  } & MultiRoundOptions
>;

/**
 * Initializes an aggregator according to the task definition, the training scheme and the aggregator parameters.
 * The effective scheme is `options.scheme` or the task's scheme. Local training
 * uses mean aggregation. Collaborative training uses the task's configured aggregator.
 *
 * For the MeanAggregator we rely on `options.scheme` and fallback on `task.trainingInformation.scheme` to infer default values.
 * Unless specified otherwise, for federated learning or local training the aggregator default to waiting
 * for a single contribution to trigger a model update.
 * (the server's model update for federated learning or our own contribution if training locally)
 * For decentralized learning the aggregator defaults to waiting for every nodes' contribution to trigger a model update.
 *
 * To create the aggregator of a federated server, use `getFederatedServerAggregator` instead.
 *
 * @param task The task object associated with the current training session
 * @param options Options passed down to the aggregator's constructor
 * @returns The aggregator
 */
export function getAggregator(
  task: Task<DataType, Network>,
  options: AggregatorOptions = {},
): Aggregator {
  const scheme = options.scheme ?? task.trainingInformation.scheme;
  const aggregationConfig = parseAggregationConfig(
    scheme,
    task.trainingInformation.aggregation,
  );

  if (aggregationConfig.strategy === "secure") {
    return new SecureAggregator(aggregationConfig.params.maxShareValue);
  }

  // If options are not specified, we default to expecting a contribution from all peers, so we set the threshold to 100%

  // If scheme == 'federated' then we only expect the server's contribution at each round
  // so we set the aggregation threshold to 1 contribution
  // If scheme == 'local' then we only expect our own contribution

  return getMultiRoundAggregator(aggregationConfig, {
    roundCutOff: 0,
    threshold: 1,
    thresholdType: scheme === "decentralized" ? "relative" : "absolute",
    ...options, // user overrides defaults
  });
}

/**
 * Initializes the aggregator of a federated server according to the task definition.
 *
 * Unless specified otherwise, the server only accepts contributions from the current round
 * and waits for every connected client's contribution to trigger a model update.
 * (`task.trainingInformation.minNbOfParticipants` is enforced separately by the server)
 *
 * @param task The federated task hosted by the server
 * @param options Options passed down to the aggregator's constructor
 * @returns The aggregator
 */
export function getFederatedServerAggregator(
  task: Task<DataType, "federated">,
  options: Partial<MultiRoundOptions> = {},
): MultiRoundAggregator {
  const aggregationConfig = parseAggregationConfig(
    "federated",
    task.trainingInformation.aggregation,
  );

  return getMultiRoundAggregator(aggregationConfig, {
    roundCutOff: 0,
    threshold: 1,
    thresholdType: "relative",
    ...options, // user overrides defaults
  });
}

function getMultiRoundAggregator(
  aggregationConfig: AggregationConfig,
  options: MultiRoundOptions,
): MultiRoundAggregator {
  const { roundCutOff, threshold, thresholdType } = options;

  switch (aggregationConfig.strategy) {
    case "byzantine": {
      const { clippingRadius, maxIterations, beta } = aggregationConfig.params;

      return new ByzantineRobustAggregator(
        roundCutOff,
        threshold,
        thresholdType,
        clippingRadius,
        maxIterations,
        beta,
      );
    }
    case "mean":
      return new MeanAggregator(
        roundCutOff,
        threshold,
        thresholdType,
        aggregationConfig.params?.weightBySamples,
      );
    case "secure":
      throw new Error("secure aggregation is not a multi-round aggregator");
  }
}
