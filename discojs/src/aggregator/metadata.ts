import { z } from "zod";

/** Local round facts reported by the trainer for building per-round wire metadata. */
export interface RoundStats {
  nbSamples?: number;
}

/** Per-round metadata sent alongside a contribution for weighted mean aggregation. */
export const meanAggregationMetadataSchema = z.strictObject({
  nbSamples: z.number().int().positive(),
});

/**
 * Aggregator-specific contribution metadata.
 * The receiving server/peer already knows which aggregator is active for the session
 * and validates that the payload matches what that aggregator expects.
 */
export const aggregationMetadataSchema = z.union([
  meanAggregationMetadataSchema,
]);

/** Validated aggregator-specific contribution metadata. */
export type AggregationMetadata = z.infer<typeof aggregationMetadataSchema>;
