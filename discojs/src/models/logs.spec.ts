import { Map } from "immutable";
import { describe, expect, it } from "vitest";

import { EpochLogs } from "#models/logs";

describe("EpochLogs", () => {
  it("averages loss and every tracked metric across batches", () => {
    const epoch = new EpochLogs(
      [
        {
          loss: 1.0,
          metrics: Map({ mae: 2.0, mse: 4.0 }),
          memoryUsage: 0.5,
        },
        {
          loss: 3.0,
          metrics: Map({ mae: 6.0, mse: 10.0 }),
          memoryUsage: 1.2,
        },
      ],
      100,
    );

    expect(epoch.training.loss).toBeCloseTo(2.0);
    expect(epoch.training.metrics.toObject()).toEqual({ mae: 4.0, mse: 7.0 });
    expect(epoch.peakMemory).toBe(1.2);
  });

  it("returns NaN loss and empty metrics when there are no batches", () => {
    const epoch = new EpochLogs([], 0);

    expect(Number.isNaN(epoch.training.loss)).toBe(true);
    expect(epoch.training.metrics.isEmpty()).toBe(true);
    expect(epoch.peakMemory).toBe(0);
  });
});
