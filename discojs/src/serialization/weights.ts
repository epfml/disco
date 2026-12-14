import { WeightsContainer } from "#weights/index";

import type { Encoded } from "#serialization/coder";
import {
  encode as encodeGeneric,
  decode as decodeGeneric,
} from "#serialization/coder";

type Serialized = {
  shape: number[];
  data: Float32Array;
};

function isSerialized(raw: unknown): raw is Serialized {
  if (typeof raw !== "object" || raw === null) return false;

  const { shape, data }: Partial<Record<"shape" | "data", unknown>> = raw;

  if (
    !(
      Array.isArray(shape) &&
      shape.every(
        (e): e is number =>
          typeof e === "number" && Number.isSafeInteger(e) && e >= 0,
      )
    ) ||
    !(data instanceof Float32Array)
  )
    return false;

  // ensure the shape matches the data
  if (shape.reduce((acc, e) => acc * e, 1) !== data.length) return false;

  const _: Serialized = { shape, data };

  return true;
}

export function encode(weights: WeightsContainer): Encoded {
  const serialized: Serialized[] = weights.weights.map(({ shape, data }) => ({
    shape: [...shape],
    data,
  }));

  return encodeGeneric(serialized);
}

export function decode(encoded: Encoded): WeightsContainer {
  const raw = decodeGeneric(encoded);

  if (!(Array.isArray(raw) && raw.every(isSerialized)))
    throw new Error("expected to decode an array of serialized weights");

  return new WeightsContainer(raw);
}
