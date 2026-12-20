import type { RoundStatus, deserializeTaskFromJSON } from "@epfml/discojs";

import type { DatasetSource } from "../dataset_input/source";

// Plain objects are used across postMessage because structuredClone strips immutable.Map's prototype.
export interface SerializedValidationMetrics {
  loss: number;
  metrics: Record<string, number>;
}

export interface SerializedBatchLogs {
  loss: number;
  metrics: Record<string, number>;
  memoryUsage: number;
}

export type ToWorker =
  | {
      type: "start";
      task: Parameters<typeof deserializeTaskFromJSON>[0];
      serverUrl: string;
      peerPort?: MessagePort;
      datasetSource: DatasetSource;
      scheme: "local" | "federated" | "decentralized";
    }
  | { type: "stop" };

export type FromWorker =
  | { type: "stopping" }
  | { type: "closed"; error?: string }
  | { type: "status"; status: RoundStatus }
  | { type: "participants"; count: number }
  | { type: "batch"; log: SerializedBatchLogs }
  | {
      type: "epoch";
      batches: SerializedBatchLogs[];
      epochTime: number;
      validation?: SerializedValidationMetrics;
    }
  | {
      type: "round";
      participants: number;
      preRoundValidation?: SerializedValidationMetrics;
      postAggregationValidation?: SerializedValidationMetrics;
    }
  | { type: "finished"; stopped: boolean; model?: Uint8Array }
  | { type: "error"; message: string; errorName?: string; model?: Uint8Array };
