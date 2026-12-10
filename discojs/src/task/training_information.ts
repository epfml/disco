import { z } from "zod";

import type { DataType, Network } from "#types/index";
import { Tokenizer } from "#models/index";

const privacySchema = z.object({
  // reduce training accuracy and improve privacy.
  differentialPrivacy: z
    .object({
      // maximum weights difference between each epoch, used for differential privacy
      clippingRadius: z.number().positive().default(1),
      // privacy budget, used to compute the variance of Gaussian noise
      epsilon: z.number().positive(),
      // small probability that the privacy guarantee may not hold
      delta: z.number().gt(0).lt(1),
    })
    .optional(),
});

export const aggregationConfigSchema = z.discriminatedUnion(
  "aggregationStrategy",
  [
    z.object({
      aggregationStrategy: z.literal("mean"),
      aggregationParams: z
        .strictObject({
          weightBySamples: z.boolean().default(false),
        })
        .optional(), // Otherwise we would need to specify weightBySamples for all default tasks
    }),
    z.object({
      aggregationStrategy: z.literal("byzantine"),
      aggregationParams: z
        .strictObject({
          clippingRadius: z.number().positive().default(1.0),
          maxIterations: z.number().int().positive().default(1),
          beta: z.number().min(0).max(1).default(0.9),
        })
        .default({ clippingRadius: 1.0, maxIterations: 1, beta: 0.9 }),
    }),
    z.object({
      aggregationStrategy: z.literal("secure"),
      aggregationParams: z
        .strictObject({
          maxShareValue: z.number().positive().int().default(100),
        })
        .default({ maxShareValue: 100 }),
    }),
  ],
);

export type AggregationConfig = z.infer<typeof aggregationConfigSchema>;
export type AggregationStrategy = AggregationConfig["aggregationStrategy"];

export const FEDERATED_AGGREGATION_STRATEGIES = ["byzantine", "mean"] as const;
export const DECENTRALIZED_AGGREGATION_STRATEGIES = [
  ...FEDERATED_AGGREGATION_STRATEGIES,
  "secure",
] as const;

const nonLocalNetworkSchema = z
  .object({
    // minimum number of participants required to train collaboratively
    // In decentralized Learning the default is 3, in federated learning it is 2
    minNbOfParticipants: z.number().positive().int(),
    privacy: privacySchema
      .transform((o) => (o.differentialPrivacy === undefined ? undefined : o))
      .optional(),
  })
  .and(aggregationConfigSchema);

export namespace TrainingInformation {
  export const baseSchema = z.object({
    // number of epochs to run training for
    epochs: z.number().positive().int(),
    // number of epochs between each weight sharing round.
    // e.g.if 3 then weights are shared every 3 epochs (in the distributed setting).
    roundDuration: z.number().positive().int(),
    // for GPT text tasks, number of training batches between each weight sharing round.
    // roundDuration is ignored if roundIterations is set
    roundIterations: z.number().positive().int().optional(),
    // run validation every N aggregation rounds. If 0, validation metrics are skipped.
    validationFrequency: z.number().nonnegative().int().optional(),
    // whether to validate before aggregation, after aggregation, or at both points
    validationMode: z.enum(["before", "after", "both"]).optional(),
    // fraction of data to keep for validation, note this only works for image data
    validationSplit: z.number().min(0).max(1),
    // batch size of training data
    batchSize: z.number().positive().int(),
    // Tensor framework used by the model
    tensorBackend: z.enum(["gpt", "tfjs"]),
  });

  export const dataTypeToSchema = {
    image: z.object({
      // classes, e.g. if two class of images, one with dogs and one with cats, then we would
      // define ['dogs', 'cats'].
      LABEL_LIST: z.array(z.string()).min(1),
      // height of image to resize to
      IMAGE_W: z.number().positive().int(),
      // width of image to resize to
      IMAGE_H: z.number().positive().int(),
    }),
    tabular: z.object({
      // the columns to be chosen as input data for the model
      inputColumns: z.array(z.string()),
      // categorical columns to be chosen as input data for the model,
      // mapped to their categories; other input columns are numerical
      categoricalColumns: z
        .record(z.string(), z.array(z.string().min(1)).min(1))
        .optional(),
      // the columns to be predicted by the model
      outputColumn: z.string(),
    }),
    text: z.object({
      // should be set with the name of a Transformers.js pre-trained tokenizer, e.g., 'Xenova/gpt2'.
      tokenizer: z.instanceof(Tokenizer),
      // the maximum length of a input string used as input to a GPT model. It is used during preprocessing to
      // truncate strings to a maximum length. The default value is tokenizer.model_max_length
      contextLength: z.number().positive().int(),
      // Goldfish loss drops a deterministic subset of shifted target-token losses while keeping full inputs.
      goldfishLoss: z
        .object({
          enabled: z.boolean(),
          k: z.number().positive().int().default(4),
          h: z.number().positive().int().default(13),
          padTokenId: z.number().int().optional(),
        })
        .optional(),
      learningRate: z.number().positive().optional(),
    }),
  } satisfies Record<DataType, unknown>;

  export const networkToSchema = {
    decentralized: z
      .object({
        scheme: z.literal("decentralized"),
        aggregationStrategy: z.literal(DECENTRALIZED_AGGREGATION_STRATEGIES),

        // Maximum number of retries for connection failures
        maxConnectionRetry: z.number().nonnegative().int().default(3),

        // Maximum time for waiting peer connection
        maxPeerConnectionTime: z.number().nonnegative().int().default(60_000),

        // Maximum time for waiting for the latest model syncing
        // (used when new client joins in the middle of the training)
        maxModelSyncTime: z.number().nonnegative().int().default(30_000),
      })
      .and(nonLocalNetworkSchema),
    federated: z
      .object({
        scheme: z.literal("federated"),
        aggregationStrategy: z.literal(FEDERATED_AGGREGATION_STRATEGIES),
      })
      .and(nonLocalNetworkSchema),
    local: z.object({
      scheme: z.literal("local"),
      aggregationStrategy: z.literal("mean"),
      aggregationParams: z.undefined().optional(),
    }),
  } satisfies Record<Network, unknown>;
}

export type TrainingInformation<
  D extends DataType,
  N extends Network,
> = z.infer<typeof TrainingInformation.baseSchema> &
  z.infer<(typeof TrainingInformation.dataTypeToSchema)[D]> &
  z.infer<(typeof TrainingInformation.networkToSchema)[N]>;

/**
 * Validates and resolves default aggregator parameters from training information.
 */
export function parseAggregationConfig(
  info: Pick<
    TrainingInformation<DataType, Network>,
    "aggregationStrategy" | "aggregationParams"
  >,
): AggregationConfig {
  return aggregationConfigSchema.parse({
    aggregationStrategy: info.aggregationStrategy,
    aggregationParams: info.aggregationParams,
  });
}

/**
 * Whether contributions are weighted by the number of samples their node trained on.
 */
export function isWeightedBySamples(
  info: Pick<
    TrainingInformation<DataType, Network>,
    "aggregationStrategy" | "aggregationParams"
  >,
): boolean {
  const config = parseAggregationConfig(info);
  return (
    config.aggregationStrategy === "mean" &&
    config.aggregationParams?.weightBySamples === true
  );
}
