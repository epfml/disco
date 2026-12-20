import { List, Map } from "immutable";

export interface ValidationMetrics {
  loss: number;
  metrics: Map<string, number>;
}

export interface BatchLogs {
  loss: number;
  metrics: Map<string, number>;
  memoryUsage: number; // GB
}

export class EpochLogs {
  public readonly batches: List<BatchLogs>;
  public readonly epochTime: number;

  constructor(
    batches: Iterable<BatchLogs>,
    epochTime: number,
    public readonly validation?: ValidationMetrics,
  ) {
    this.batches = List(batches);
    this.epochTime = epochTime;
  }

  get training(): ValidationMetrics {
    if (this.batches.isEmpty()) {
      return { loss: Number.NaN, metrics: Map() };
    }

    const sum = this.batches.reduce(
      (acc, batch) => ({
        loss: acc.loss + batch.loss,
        metrics: acc.metrics.mergeWith((a, b) => a + b, batch.metrics),
      }),
      { loss: 0, metrics: Map<string, number>() },
    );

    return {
      loss: sum.loss / this.batches.size,
      metrics: sum.metrics.map((value) => value / this.batches.size),
    };
  }

  get peakMemory(): number {
    return this.batches.map((batch) => batch.memoryUsage).max() ?? 0;
  }
}
