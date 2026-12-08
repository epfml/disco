import type * as tf from "@tensorflow/tfjs";

import type { DataType } from "#types/index";
import type { BatchLogs, EpochLogs, Model } from "#models/index";
import type { WeightsContainer } from "#weights/index";

/**
 * Per-round context passed to `TrainingHook` and `CommunicationTransform` callbacks.
 */
export interface HookContext<D extends DataType = DataType> {
  /** Model being trained by the `Trainer`. */
  readonly model: Model<D>;
  /** Zero-based count of rounds executed locally by this client. */
  readonly clientRound: number;
  /** Session aggregation round from the client's aggregator, captured at round start. */
  readonly sessionRound: number;
  /** Total planned rounds for this client. */
  readonly totalClientRounds: number;
  /** Zero-based epoch index within the current round, if currently inside an epoch. */
  readonly epoch?: number;
  /** Zero-based batch index within the current epoch, when driven by `Model.train`. */
  readonly batch?: number;
  /** Total number of batches trained so far in the current round. */
  readonly batchCount: number;

  /**
   * Lazily clones and caches `model.weights` at most once per round.
   * Callers must request it before local training begins (unless communication
   * transforms already primed it) and must not mutate or dispose the returned container.
   */
  roundStartWeights(): WeightsContainer;

  /**
   * Returns a zero-copy view indexing trainable tensors inside `roundStartWeights()`.
   * Callers must not mutate or dispose the returned container.
   */
  roundStartTrainableWeights(): WeightsContainer;
}

/**
 * Local training lifecycle hook (Axis 2).
 */
export interface TrainingHook<D extends DataType = DataType>
  extends Partial<Disposable> {
  /** Set to true if this hook reads `ctx.totalClientRounds` during fixed-iteration training. */
  readonly needsTotalClientRounds?: boolean;
  /** Called at the start of a round, before pre-aggregation evaluation and local training. */
  onRoundBegin?(ctx: HookContext<D>): Promise<void> | void;
  /** Called before each local epoch or iteration chunk starts. */
  onEpochBegin?(ctx: HookContext<D>): Promise<void> | void;
  /** Called after each local epoch or iteration chunk completes. */
  onEpochEnd?(logs: EpochLogs, ctx: HookContext<D>): Promise<void> | void;
  /** Called before each local training batch begins. */
  onBatchBegin?(ctx: HookContext<D>): Promise<void> | void;
  /** Called after each local training batch completes. */
  onBatchEnd?(logs: BatchLogs, ctx: HookContext<D>): Promise<void> | void;
  /** Augments the per-batch scalar training loss during optimization. */
  computeLoss?(baseLoss: tf.Scalar, ctx: HookContext<D>): tf.Scalar;
  /** Called at the end of a round, after aggregation and post-aggregation validation. */
  onRoundEnd?(ctx: HookContext<D>): Promise<void> | void;
}

/**
 * Communication-boundary transform applied around round weight exchange (Axis 3).
 */
export interface CommunicationTransform<D extends DataType = DataType>
  extends Partial<Disposable> {
  /** Set to true if this transform reads `ctx.totalClientRounds` during fixed-iteration training. */
  readonly needsTotalClientRounds?: boolean;
  /**
   * Transforms local weights right before sending them to the network.
   * Must NOT mutate or dispose `weights`; either return `weights` unchanged or return a
   * newly allocated `WeightsContainer` whose tensors do not alias `weights`.
   */
  onBeforeCommunication?(
    weights: WeightsContainer,
    ctx: HookContext<D>,
  ): Promise<WeightsContainer> | WeightsContainer;

  /**
   * Transforms aggregated weights received from the network before applying them to the model.
   * Must NOT mutate or dispose `aggregatedWeights`; either return `aggregatedWeights`
   * unchanged or return a newly allocated `WeightsContainer` whose tensors do not alias it.
   * `client.finishRound` still receives the unmodified network weights.
   */
  onAfterAggregation?(
    aggregatedWeights: WeightsContainer,
    ctx: HookContext<D>,
  ): Promise<WeightsContainer> | WeightsContainer;
}

/**
 * Resolved training hooks and communication transforms for a `Trainer` instance.
 */
export interface TrainingPipeline<D extends DataType = DataType> {
  /** Local training hooks to invoke during each round. */
  readonly trainingHooks: readonly TrainingHook<D>[];
  /** Transforms to apply around round weight exchange. */
  readonly communicationTransforms: readonly CommunicationTransform<D>[];
}
