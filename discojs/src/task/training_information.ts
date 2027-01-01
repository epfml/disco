import { z } from "zod";

import type { DataType, Network } from "#types/index";
import { Tokenizer } from "#models/index";

const privacyConfigSchema = z.strictObject({
  // maximum weights difference between each round, used for differential privacy
  clippingRadius: z.number().positive().default(1),
  // privacy budget, used to compute the variance of Gaussian noise
  epsilon: z.number().positive(),
  // small probability that the privacy guarantee may not hold
  delta: z.number().gt(0).lt(1),
});

export type PrivacyConfig = z.infer<typeof privacyConfigSchema>;

const precommunicationConfigSchema = z
  .strictObject({
    // reduce training accuracy and improve privacy
    privacy: privacyConfigSchema.optional(),
  })
  .transform((o) => (o.privacy === undefined ? undefined : o));

const meanAggregationConfigSchema = z.strictObject({
  strategy: z.literal("mean"),
  params: z
    .strictObject({ weightBySamples: z.boolean().default(false) })
    .default({ weightBySamples: false }),
});

const byzantineAggregationConfigSchema = z.strictObject({
  strategy: z.literal("byzantine"),
  params: z
    .strictObject({
      clippingRadius: z.number().positive().default(1.0),
      maxIterations: z.number().int().positive().default(1),
      beta: z.number().min(0).max(1).default(0.9),
    })
    .default({ clippingRadius: 1.0, maxIterations: 1, beta: 0.9 }),
});

const secureAggregationConfigSchema = z.strictObject({
  strategy: z.literal("secure"),
  params: z
    .strictObject({
      maxShareValue: z.number().positive().int().default(100),
    })
    .default({ maxShareValue: 100 }),
});

const goldfishLossConfigSchema = z.strictObject({
  enabled: z.boolean(),
  k: z.number().positive().int().default(4),
  h: z.number().positive().int().default(13),
  padTokenId: z.number().int().optional(),
});

// Accept {} for uniform { name, params } parsing while rejecting unknown keys
const emptyParametersSchema = z
  .strictObject({})
  .transform(() => undefined)
  .optional();

const standardTrainingStrategySchema = z.strictObject({
  name: z.literal("standard"),
  params: emptyParametersSchema,
});

const fedproxTrainingStrategySchema = z.strictObject({
  name: z.literal("fedprox"),
  params: z
    .strictObject({
      // Proximal penalty coefficient mu in (mu / 2) * ||w - w^(t)||^2
      mu: z.number().positive().default(0.01),
    })
    .default({ mu: 0.01 }),
});

/** Validated Axis 2 local training strategy configuration. */
export const trainingStrategySchema = z.discriminatedUnion("name", [
  standardTrainingStrategySchema,
  fedproxTrainingStrategySchema,
]);

export type TrainingStrategyConfig = z.infer<typeof trainingStrategySchema>;
export type TrainingStrategyName = TrainingStrategyConfig["name"];

export const TRAINING_STRATEGIES = ["standard", "fedprox"] as const;

const trainingConfigSchema = z
  .strictObject({
    // Local training strategy (defaults to standard ERM when omitted)
    strategy: trainingStrategySchema.optional(),
    // Optional optimizer learning-rate override applied in place without resetting optimizer state
    learningRate: z.number().positive().optional(),
    // Goldfish loss drops a deterministic subset of shifted target-token losses while keeping full inputs
    goldfishLoss: goldfishLossConfigSchema.optional(),
  })
  .transform((o) =>
    o.strategy === undefined &&
    o.learningRate === undefined &&
    o.goldfishLoss === undefined
      ? undefined
      : o,
  );

export namespace TrainingInformation {
  export const baseSchema = z.object({
    // number of epochs to run training for
    epochs: z.number().positive().int(),
    // number of epochs between each weight sharing round.
    // e.g.if 3 then weights are shared every 3 epochs (in the distributed setting).
    roundDuration: z.number().positive().int(),
    // number of training batches between each weight sharing round.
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
    // Axis 2: local optimization options
    training: trainingConfigSchema.optional(),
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
      learningRate: z
        .never({
          error:
            "legacy 'learningRate' field was moved to 'training.learningRate'",
        })
        .optional(),
      goldfishLoss: z
        .never({
          error:
            "legacy 'goldfishLoss' field was moved to 'training.goldfishLoss'",
        })
        .optional(),
    }),
  } satisfies Record<DataType, unknown>;

  const legacyPrivacyField = z
    .never({
      error: "legacy 'privacy' field was moved to 'precommunication.privacy'",
    })
    .optional();

  export const networkToSchema = {
    decentralized: z.object({
      scheme: z.literal("decentralized"),
      // minimum number of participants required to train collaboratively
      // In decentralized Learning the default is 3, in federated learning it is 2
      minNbOfParticipants: z.number().positive().int(),
      aggregation: z.discriminatedUnion("strategy", [
        meanAggregationConfigSchema,
        byzantineAggregationConfigSchema,
        secureAggregationConfigSchema,
      ]),
      precommunication: precommunicationConfigSchema.optional(),
      privacy: legacyPrivacyField,

      // Maximum number of retries for connection failures
      maxConnectionRetry: z.number().nonnegative().int().default(3),

      // Maximum time for waiting peer connection
      maxPeerConnectionTime: z.number().nonnegative().int().default(60_000),

      // Maximum time for waiting for the latest model syncing
      // (used when new client joins in the middle of the training)
      maxModelSyncTime: z.number().nonnegative().int().default(30_000),
    }),
    federated: z.object({
      scheme: z.literal("federated"),
      minNbOfParticipants: z.number().positive().int(),
      aggregation: z.discriminatedUnion("strategy", [
        meanAggregationConfigSchema,
        byzantineAggregationConfigSchema,
      ]),
      precommunication: precommunicationConfigSchema.optional(),
      privacy: legacyPrivacyField,
    }),
    local: z.object({
      scheme: z.literal("local"),
      aggregation: z.discriminatedUnion("strategy", [
        meanAggregationConfigSchema,
      ]),
    }),
  } satisfies Record<Network, unknown>;
}

export type TrainingInformation<
  D extends DataType,
  N extends Network,
> = z.infer<typeof TrainingInformation.baseSchema> &
  z.infer<(typeof TrainingInformation.dataTypeToSchema)[D]> &
  z.infer<(typeof TrainingInformation.networkToSchema)[N]>;

export type AggregationConfig = z.infer<
  (typeof TrainingInformation.networkToSchema)[Network]["shape"]["aggregation"]
>;
export type AggregationStrategy = AggregationConfig["strategy"];

/** Lists the aggregation strategies accepted by the network schema. */
export function aggregationStrategiesFor(
  scheme: Network,
): readonly AggregationStrategy[] {
  return TrainingInformation.networkToSchema[
    scheme
  ].shape.aggregation.options.flatMap((option) => [
    ...option.shape.strategy.values,
  ]);
}

/**
 * Resolves aggregation for a training session. Local sessions always use mean
 * aggregation. Collaborative sessions validate the supplied config and apply defaults.
 */
export function parseAggregationConfig(
  scheme: Network,
  config: { strategy: AggregationStrategy; params?: unknown },
): AggregationConfig {
  const schema = TrainingInformation.networkToSchema[scheme].shape.aggregation;
  if (scheme === "local") {
    return schema.parse({ strategy: "mean" });
  }

  if (!aggregationStrategiesFor(scheme).includes(config.strategy)) {
    throw new Error(
      `${config.strategy} aggregation is not supported for ${scheme} training`,
    );
  }
  return schema.parse(config);
}

/**
 * Whether contributions are weighted by the number of samples their node trained on.
 */
export function isWeightedBySamples(
  info: Pick<TrainingInformation<DataType, Network>, "scheme" | "aggregation">,
): boolean {
  const config = parseAggregationConfig(info.scheme, info.aggregation);
  return config.strategy === "mean" && config.params.weightBySamples;
}
