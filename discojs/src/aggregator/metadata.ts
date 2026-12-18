import { z } from "zod";

/** Per-round metadata sent alongside a contribution for weighted mean aggregation. */
export const meanAggregationMetadataSchema = z.strictObject({
  strategy: z.literal("mean"),
  nbSamples: z.number().int().positive(),
});

/**
 * Discriminated union of aggregator-specific contribution metadata.
 * Aggregators that require additional per-round data register a variant here.
 */
export const aggregationMetadataSchema = z.discriminatedUnion("strategy", [
  meanAggregationMetadataSchema,
]);

/** Validated aggregator-specific contribution metadata. */
export type AggregationMetadata = z.infer<typeof aggregationMetadataSchema>;
