import { List } from "immutable";

export interface ValidationMetrics {
  accuracy: number;
  loss: number;
}

export interface BatchLogs {
  accuracy: number;
  loss: number;
  memoryUsage: number; // GB
  nbSamples: number; // how many samples the batch trained on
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

  get training(): Record<"accuracy" | "loss", number> {
    const sum = this.batches.reduce(
      (acc, batch) => ({
        accuracy: acc.accuracy + batch.accuracy,
        loss: acc.loss + batch.loss,
      }),
      { loss: 0, accuracy: 0 },
    );

    return {
      accuracy: sum.accuracy / this.batches.size,
      loss: sum.loss / this.batches.size,
    };
  }

  /** Number of samples trained on during the epoch. */
  get nbSamples(): number {
    return this.batches.reduce((sum, batch) => sum + batch.nbSamples, 0);
  }

  get peakMemory(): number {
    return this.batches.map((batch) => batch.memoryUsage).max() ?? 0;
  }
}
