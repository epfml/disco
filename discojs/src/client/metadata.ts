import { z } from "zod";

import {
  aggregationMetadataSchema,
  type RoundStats,
} from "#aggregator/metadata";

export type { RoundStats };

/**
 * Extensible envelope for per-round metadata carried alongside a model payload.
 * Independent features (e.g. aggregator-specific metadata, future protocol-level
 * validation statistics) occupy separate optional keys so they compose cleanly.
 */
export const roundMetadataSchema = z.strictObject({
  aggregation: aggregationMetadataSchema.optional(),
});

/** Validated per-round communication metadata. */
export type RoundMetadata = z.infer<typeof roundMetadataSchema>;
