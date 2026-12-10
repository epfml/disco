import type { HookContext, TrainingHook } from "#models/model";
import type { DataType } from "#types/index";
import type { WeightsContainer } from "#weights/index";

export type { HookContext, TrainingHook };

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
