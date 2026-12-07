import type tf from "@tensorflow/tfjs";
import { z } from "zod";

import { encode as w_encode, decode as w_decode } from "#serialization/weights";
import { GPT } from "#models/implementations/index";
import type { GPTConfig } from "#models/implementations/index";
import { TFJS } from "#models/tfjs";
import type { Model, ModelMetadata } from "#models/model";
import type { DataType } from "#types/index";

import type { Encoded } from "#serialization/coder";
import {
  encode as encodeGeneric,
  decode as decodeGeneric,
  isEncoded,
} from "#serialization/coder";

const Type = {
  TFJS: 0,
  GPT: 1,
} as const;

// numbers are finite as zod rejects NaN and Infinity
const standardizationStatsSchema = z
  .object({
    means: z.record(z.string(), z.number()),
    stds: z.record(z.string(), z.number().nonnegative()),
  })
  .refine(
    ({ means, stds }) => {
      const meanColumns = Object.keys(means);
      const stdColumns = new Set(Object.keys(stds));
      return (
        meanColumns.length === stdColumns.size &&
        meanColumns.every((column) => stdColumns.has(column))
      );
    },
    { message: "means and stds should be defined for the same columns" },
  );

const metadataSchema = z.object({
  tabularStandardization: standardizationStatsSchema.optional(),
}) satisfies z.ZodType<ModelMetadata>;

/**
 * Parse the metadata of a TFJS model
 *
 * @throws if malformed or given for a non-tabular model
 */
function decodeMetadata(
  raw: unknown,
  datatype: "image" | "tabular",
): ModelMetadata | undefined {
  // msgpack decodes an undefined array entry as null
  if (raw === undefined || raw === null) return undefined;

  // metadata only holds tabular standardization
  if (datatype !== "tabular")
    throw new Error(
      `invalid TFJS model encoding: metadata is only supported for tabular models, got ${datatype}`,
    );

  const parsed = metadataSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `invalid TFJS model encoding: invalid metadata: ${z.prettifyError(parsed.error)}`,
    );
  return parsed.data;
}

export async function encode(model: Model<DataType>): Promise<Encoded> {
  switch (true) {
    case model instanceof TFJS: {
      const serialized = await model.serialize();
      return encodeGeneric([Type.TFJS, ...serialized]);
    }
    case model instanceof GPT: {
      const { weights, config } = await model.serialize();
      const serializedWeights = await w_encode(weights);
      return encodeGeneric([Type.GPT, serializedWeights, config]);
    }
    default:
      throw new Error("unknown model type");
  }
}

export async function decode(encoded: Encoded): Promise<Model<DataType>> {
  const raw = decodeGeneric(encoded);

  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error(
      "invalid encoding, encoding isn't an array or doesn't contain enough values",
    );
  }

  const type = raw[0] as unknown;
  if (typeof type !== "number") {
    throw new Error(
      "invalid encoding, first encoding field should be the model type",
    );
  }

  const rawModel = raw[1] as unknown;
  switch (type) {
    case Type.TFJS: {
      if (raw.length !== 3 && raw.length !== 4)
        throw new Error(
          "invalid TFJS model encoding: should be an array of length 3 or 4",
        );
      const [rawDatatype, rawModel, rawMetadata] = raw.slice(1) as unknown[];

      let datatype;
      switch (rawDatatype) {
        case "image":
        case "tabular":
          datatype = rawDatatype;
          break;
        default:
          throw new Error("invalid TFJS model encoding: invalid DataType");
      }

      return await TFJS.deserialize([
        datatype,
        // TODO totally unsafe casting
        rawModel as tf.io.ModelArtifacts,
        // metadata for tabular task standardization
        decodeMetadata(rawMetadata, datatype),
      ]);
    }
    case Type.GPT: {
      let config;
      if (raw.length == 2) {
        config = undefined;
      } else if (raw.length == 3) {
        config = raw[2] as GPTConfig;
      } else {
        throw new Error(
          "invalid encoding, gpt-tfjs model encoding should be an array of length 2 or 3",
        );
      }

      if (!isEncoded(rawModel))
        throw new Error(
          "invalid encoding, gpt-tfjs model weights should be an encoding of its weights",
        );
      const weights = w_decode(rawModel);
      // the model's variables take their own reference, free the decoded ones
      try {
        return GPT.deserialize({ weights, config });
      } finally {
        weights.dispose();
      }
    }
    default:
      throw new Error("invalid encoding, model type unrecognized");
  }
}
