import type * as tf from "@tensorflow/tfjs";

import type { Batched, Dataset } from "#dataset/index";
import type { BatchLogs, EpochLogs, ValidationMetrics } from "#models/logs";
import type { StandardizationStats } from "#processing/tabular";
import type { DataFormat, DataType } from "#types/index";
import { WeightsContainer } from "#weights/index";

export type ModelMetadata = {
  tabularStandardization?: StandardizationStats;
};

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

/** Options controlling a single `Model.train` call. */
export interface TrainOptions<D extends DataType = DataType> {
  /** Local training hooks invoked at batch boundaries and inside the autograd step. */
  readonly hooks?: readonly TrainingHook<D>[];
  /** Per-round hook context passed to batch and loss callbacks. */
  readonly hookContext?: HookContext<D>;
  /** Maximum number of batches to consume from `trainingDataset` during this call. */
  readonly maxBatches?: number;
}

/**
 * Trainable predictor
 *
 * Allow for various implementation of models (various train function, tensor-library, ...)
 **/
// TODO make it typesafe: same shape of data/input/weights
export abstract class Model<D extends DataType> implements Disposable {
  /** Kind of data this predictor understands */
  abstract readonly datatype: D;

  // TODO don't allow external access but upgrade train to return weights on every epoch
  /** Return training state */
  abstract get weights(): WeightsContainer;
  /** Set training state */
  abstract set weights(ws: WeightsContainer);

  /** Boolean mask aligned with `weights` marking trainable parameters. */
  get trainableMask(): readonly boolean[] {
    return this.weights.weights.map(() => true);
  }

  /** Zero-copy view of trainable weights aligned with `trainableMask`. */
  get trainableWeights(): WeightsContainer {
    const mask = this.trainableMask;
    return new WeightsContainer(this.weights.weights.filter((_, i) => mask[i]));
  }

  /** Optional metadata for tabular task data standardization */
  metadata?: ModelMetadata;

  /**
   * Updates the model optimizer's learning rate in place without resetting
   * stateful optimizer slots (such as Adam moments).
   */
  setLearningRate(_lr: number): void {
    throw new Error(
      `${this.constructor.name} does not support updating learning rate`,
    );
  }

  /** Attaches an optional client identifier to debug logs produced by this model. */
  setDebugLabel(_label: string): void {}

  /**
   * Improve predictor
   *
   * @param trainingDataset dataset to optimize for
   * @param validationDataset dataset to measure how well it is training
   * @param options optional training hooks, hook context, and batch limit
   * @yields on every batch, training can be stopped by `return`ing or `throw`ing it
   */
  abstract train(
    trainingDataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    options?: TrainOptions<D>,
  ): AsyncGenerator<BatchLogs, EpochLogs>;

  /** Predict likely values */
  // TODO extract in separated TrainedModel?
  abstract predict(
    batch: Batched<DataFormat.ModelEncoded[D][0]>,
  ): Promise<Batched<DataFormat.ModelEncoded[D][1]>>;

  /**
   * Return validation metrics
   */
  abstract evaluate(
    _validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): Promise<ValidationMetrics>;

  /**
   * This method is automatically called to cleanup the memory occupied by the model
   * when leaving the definition scope if the instance has been defined with the `using` keyword.
   * For example:
   * function f() {
   *   using model = new Model();
   * }
   * Calling f() will call the model's dispose method when exiting the function.
   */
  [Symbol.dispose](): void {
    this.dispose();
  }

  abstract dispose(): void;
}
