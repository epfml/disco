import * as tf from "@tensorflow/tfjs";

import type { HookContext, TrainingHook } from "#models/model";
import type { DataType } from "#types/index";

type LossFn = (yTrue: tf.Tensor, yPred: tf.Tensor) => tf.Tensor;
type SequentialWithInner = tf.LayersModel & { readonly model?: tf.LayersModel };

/** Parameters for executing a single supervised TensorFlow.js autograd step. */
export interface RunTFJSStepParams<D extends DataType> {
  /** Compiled TFJS or GPT LayersModel being trained. */
  readonly tfModel: tf.LayersModel;
  /** Optimizer bound to the model. */
  readonly optimizer: tf.Optimizer;
  /** Input batch tensor. */
  readonly xs: tf.Tensor;
  /** Target batch tensor. */
  readonly ys: tf.Tensor;
  /** Computes per-example or scalar data loss given targets and model outputs. */
  readonly computeDataLoss: LossFn;
  /** Optional batch accuracy metric aligned with the model's compiled output. */
  readonly computeAccuracy?: LossFn;
  /** Optional local training hooks to invoke inside the step. */
  readonly hooks?: readonly TrainingHook<D>[];
  /** Per-batch hook context required when any hook defines `computeLoss`. */
  readonly hookContext?: HookContext<D>;
  /** Optional model-level gradient post-processor (e.g. GPT global norm clipping). */
  readonly postProcessGradients?: (
    grads: Record<string, tf.Tensor>,
  ) => Record<string, tf.Tensor>;
}

/**
 * Returns a non-mutating view of `ctx` carrying the active batch index and cumulative batch count.
 */
export function withBatchContext<D extends DataType>(
  ctx: HookContext<D>,
  batch: number,
  batchCount: number,
): HookContext<D> {
  return {
    model: ctx.model,
    clientRound: ctx.clientRound,
    sessionRound: ctx.sessionRound,
    getTotalClientRounds: () => ctx.getTotalClientRounds(),
    epoch: ctx.epoch,
    batch,
    batchCount,
    roundStartWeights: () => ctx.roundStartWeights(),
    roundStartTrainableWeights: () => ctx.roundStartTrainableWeights(),
  };
}

/**
 * Updates an optimizer's learning rate in place without resetting stateful slots
 * (such as Adam first/second moments).
 */
export function setOptimizerLearningRate(
  optimizer: tf.Optimizer,
  lr: number,
): void {
  if (!Number.isFinite(lr) || lr <= 0)
    throw new Error(`learningRate must be a positive finite number, got ${lr}`);

  if (
    "setLearningRate" in optimizer &&
    typeof optimizer.setLearningRate === "function"
  ) {
    (optimizer as tf.SGDOptimizer).setLearningRate(lr);
    return;
  }

  if (
    "learningRate" in optimizer &&
    typeof (optimizer as { learningRate?: unknown }).learningRate === "number"
  ) {
    // TFJS adaptive optimizers (Adam, RMSProp, Adagrad, Adadelta, Adamax) store
    // `learningRate` as a numeric property alongside their accumulator variables.
    (optimizer as { learningRate: number }).learningRate = lr;
    return;
  }

  throw new Error(
    `Optimizer ${optimizer.constructor.name} does not support in-place learning rate updates`,
  );
}

/**
 * Resolves the compiled single-output loss function from a `tf.LayersModel` or `tf.Sequential`.
 */
export function resolveCompiledLoss(tfModel: tf.LayersModel): LossFn {
  // tf.Sequential delegates compile() to its internal LayersModel without copying lossFunctions.
  const lossFn =
    tfModel.lossFunctions?.[0] ??
    (tfModel as SequentialWithInner).model?.lossFunctions?.[0] ??
    (typeof tfModel.loss === "function" ? tfModel.loss : undefined);

  if (lossFn === undefined)
    throw new Error("TFJS model must be compiled with a resolved loss");

  return lossFn;
}

/**
 * Resolves TFJS's compiled accuracy metric so binary/categorical/sparse accuracy
 * dispatch matches `model.fit()` (preserving e.g. `binaryAccuracy` on 2-unit `binaryCrossentropy` models).
 */
export function resolveCompiledAccuracy(
  tfModel: tf.LayersModel,
): LossFn | undefined {
  const accIndex = tfModel.metricsNames.indexOf("acc");
  // Single-output compiled models prepend "loss" to metricsNames while metricsTensors omits it.
  if (accIndex <= 0) return undefined;
  return tfModel.metricsTensors[accIndex - 1]?.[0];
}

/**
 * Executes a single forward/backward optimization step over `tfModel`'s trainable variables.
 */
export async function runTFJSStep<D extends DataType>({
  tfModel,
  optimizer,
  xs,
  ys,
  computeDataLoss,
  computeAccuracy,
  hooks = [],
  hookContext,
  postProcessGradients,
}: RunTFJSStepParams<D>): Promise<{ loss: number; accuracy: number }> {
  const lossHooks = hooks.filter(
    (
      hook,
    ): hook is TrainingHook<D> &
      Required<Pick<TrainingHook<D>, "computeLoss">> =>
      hook.computeLoss !== undefined,
  );

  if (lossHooks.length > 0 && hookContext === undefined)
    throw new Error(
      "hookContext is required when training hooks implement computeLoss",
    );

  // Explicit varList isolates gradients to this model's variables in multi-client processes.
  const trainableVars = tfModel.trainableWeights.map(
    (w) => w.read() as tf.Variable,
  );

  let accTensor: tf.Scalar | undefined;
  let stepResult: { value: tf.Scalar; grads: tf.NamedTensorMap };
  try {
    stepResult = optimizer.computeGradients(() => {
      const preds = tfModel.apply(xs, { training: true });
      if (Array.isArray(preds))
        throw new Error("model outputs too many tensors");
      if (preds instanceof tf.SymbolicTensor)
        throw new Error("model outputs symbolic tensor");

      let totalLoss = computeDataLoss(ys, preds).mean().asScalar();
      for (const regularizerLoss of tfModel.calculateLosses()) {
        totalLoss = totalLoss.add(regularizerLoss).asScalar();
      }
      for (const hook of lossHooks) {
        if (hookContext === undefined)
          throw new Error("hookContext is required for computeLoss");
        totalLoss = hook.computeLoss(totalLoss, hookContext);
      }

      if (computeAccuracy !== undefined) {
        accTensor = tf.keep(computeAccuracy(ys, preds).mean().asScalar());
      }

      return totalLoss;
    }, trainableVars);
  } catch (error) {
    accTensor?.dispose();
    // TFJS Engine.gradients() skips disposing saved forward-pass tensors when f() throws.
    const { state } = tf.engine();
    if (state.gradientDepth === 0) {
      for (const node of state.activeTape) {
        tf.dispose(node.saved);
      }
      state.activeTape = [];
    }
    throw error;
  }

  const { value: lossTensor, grads } = stepResult;
  // Track all tensors produced before or by post-processing, including in-place mutations.
  const allocatedGrads: tf.Tensor[] = Object.values(grads);
  let finalGrads: Record<string, tf.Tensor> = grads;
  try {
    if (postProcessGradients !== undefined) {
      const next = postProcessGradients(finalGrads);
      allocatedGrads.push(...Object.values(next));
      finalGrads = next;
    }

    optimizer.applyGradients(finalGrads);

    const [lossData, accData] = await Promise.all([
      lossTensor.data(),
      accTensor?.data(),
    ]);
    return {
      loss: lossData[0],
      accuracy: accData !== undefined ? accData[0] : Number.NaN,
    };
  } finally {
    tf.dispose(allocatedGrads);
    lossTensor.dispose();
    accTensor?.dispose();
  }
}
