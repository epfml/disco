export const TFJS_LOSSES = [
  "binaryCrossentropy",
  "categoricalCrossentropy",
  "categoricalHinge",
  "cosineProximity",
  "hinge",
  "kullbackLeiblerDivergence",
  "logcosh",
  "meanAbsoluteError",
  "meanAbsolutePercentageError",
  "meanSquaredError",
  "meanSquaredLogarithmicError",
  "poisson",
  "sparseCategoricalCrossentropy",
  "squaredHinge",
] as const;

export type TFJSLoss = (typeof TFJS_LOSSES)[number];

/** Built-in TFJS metrics offered for each loss; the first entry is the default selection. */
export const LOSS_TO_METRICS = {
  binaryCrossentropy: ["accuracy", "crossentropy"],
  categoricalCrossentropy: ["accuracy", "crossentropy"],
  categoricalHinge: ["accuracy"],
  cosineProximity: ["cosine", "mae", "mse"],
  hinge: ["accuracy"],
  kullbackLeiblerDivergence: ["accuracy", "mae", "mse"],
  logcosh: ["mae", "mse", "mape"],
  meanAbsoluteError: ["mae", "mse", "mape"],
  meanAbsolutePercentageError: ["mape", "mae", "mse"],
  // Default to mae so the tracked metric complements rather than duplicates the MSE loss card.
  meanSquaredError: ["mae", "mse", "mape"],
  meanSquaredLogarithmicError: ["mse", "mae", "mape"],
  poisson: ["mae", "mse", "mape"],
  sparseCategoricalCrossentropy: ["accuracy", "crossentropy"],
  squaredHinge: ["accuracy"],
} as const satisfies Record<TFJSLoss, readonly string[]>;

export interface MetricDisplayInfo {
  label: string;
  shortLabel: string;
  /** "percent" scales [0, 1] by 100; "percent_raw" is already in percent units (e.g. TFJS mape). */
  unit: "percent" | "percent_raw" | "number";
  yMax?: number;
  allowNegative?: boolean;
}

const METRIC_DISPLAY: Record<string, MetricDisplayInfo> = {
  accuracy: {
    label: "Accuracy",
    shortLabel: "accuracy",
    unit: "percent",
    yMax: 100,
  },
  mae: {
    label: "Mean Absolute Error (MAE)",
    shortLabel: "MAE",
    unit: "number",
  },
  mse: {
    label: "Mean Squared Error (MSE)",
    shortLabel: "MSE",
    unit: "number",
  },
  mape: {
    label: "Mean Absolute Percentage Error (MAPE)",
    shortLabel: "MAPE",
    unit: "percent_raw",
  },
  cosine: {
    label: "Cosine Proximity",
    shortLabel: "cosine proximity",
    unit: "number",
    // TFJS cosineProximity returns negative cosine similarity in [-1, 1].
    allowNegative: true,
  },
  crossentropy: {
    label: "Cross-Entropy",
    shortLabel: "cross-entropy",
    unit: "number",
  },
};

/** Returns display metadata for a metric name, falling back to plain numeric rendering. */
export function metricDisplayInfo(name: string): MetricDisplayInfo {
  return (
    METRIC_DISPLAY[name] ?? {
      label: name,
      shortLabel: name,
      unit: "number",
    }
  );
}

/** Converts a raw logged metric value into the unit used for display and charting. */
export function metricToDisplayValue(name: string, value: number): number {
  return metricDisplayInfo(name).unit === "percent" ? value * 100 : value;
}

/** Formats a metric value for display inside the training summary card. */
export function formatMetricValue(
  name: string,
  value: number | undefined,
): string {
  if (value !== undefined && Number.isNaN(value)) return "N/A";
  return metricToDisplayValue(name, value ?? 0).toFixed(2);
}

/** Returns the unit caption shown next to a metric's current value. */
export function metricUnitCaption(
  name: string,
  split: "training" | "validation",
): string {
  const info = metricDisplayInfo(name);
  switch (info.unit) {
    case "percent":
      return `% of ${split} ${info.shortLabel}`;
    case "percent_raw":
      return `% ${split} ${info.shortLabel}`;
    case "number":
      return `${split} ${info.shortLabel}`;
  }
}
