import createDebug from "debug";
import * as tf from "@tensorflow/tfjs";

import type { HookContext, TrainingHook } from "#models/model";
import { runTFJSStep, setOptimizerLearningRate } from "#models/tfjs_step";
import type {
  GPTConfig,
  GoldfishLossConfig,
} from "#models/implementations/gpt/config";
import {
  getModelSizes,
  DefaultGPTConfig,
} from "#models/implementations/gpt/config";
import {
  getCustomAdam,
  clipByGlobalNormObj,
} from "#models/implementations/gpt/optimizers";
import { GPTArchitecture } from "#models/implementations/gpt/layers";

const debug = createDebug("discojs:models:gpt:model");

function processMemory(): Record<string, number> | undefined {
  if (typeof process === "undefined") return undefined;

  const m = process.memoryUsage();
  return {
    rssGB: m.rss / 1024 / 1024 / 1024,
    heapUsedGB: m.heapUsed / 1024 / 1024 / 1024,
    externalGB: m.external / 1024 / 1024 / 1024,
    arrayBuffersGB: m.arrayBuffers / 1024 / 1024 / 1024,
  };
}

/**
 * GPTModel extends `tf.LayersModel` and exposes a custom autograd step supporting
 * Goldfish token masking, global gradient norm clipping, AdamW, and training hooks.
 */
export class GPTModel extends tf.LayersModel {
  protected readonly config: Required<GPTConfig>;
  #debugLabel?: string;
  #goldfishLoss?: GoldfishLossConfig;

  constructor(
    partialConfig?: Partial<GPTConfig>,
    layersModel?: tf.LayersModel,
  ) {
    // Fill missing config parameters with default values
    let completeConfig: Required<GPTConfig> = {
      ...DefaultGPTConfig,
      ...partialConfig,
    };
    // Add layer sizes depending on which model has been specified
    completeConfig = {
      ...completeConfig,
      ...getModelSizes(completeConfig.modelType),
    };

    if (layersModel !== undefined) {
      super({
        inputs: layersModel.inputs,
        outputs: layersModel.outputs,
        name: layersModel.name,
      });
    } else {
      const gpt = GPTArchitecture(completeConfig);
      const { inputs, outputs, name } = gpt;
      super({ inputs, outputs, name });
    }
    this.config = completeConfig;
  }

  get getGPTConfig() {
    return this.config;
  }

  setDebugLabel(label: string): void {
    this.#debugLabel = label;
  }

  setGoldfishLoss(config: GoldfishLossConfig | undefined): void {
    this.#goldfishLoss = config?.enabled === true ? config : undefined;
  }

  #debugMessage(message: string): string {
    return this.#debugLabel === undefined
      ? message
      : `[${this.#debugLabel}] ${message}`;
  }

  override compile() {
    if (this.optimizer !== undefined) return;
    this.optimizer =
      this.config.weightDecay !== 0
        ? getCustomAdam(this, this.config.lr, this.config.weightDecay)
        : tf.train.adam(this.config.lr);
  }

  /** Updates the learning rate in place without resetting optimizer state. */
  setLearningRate(lr: number): void {
    if (this.optimizer === undefined)
      throw new Error("GPTModel optimizer is not compiled");
    setOptimizerLearningRate(this.optimizer, lr);
    this.config.lr = lr;
  }

  /** Runs a single supervised autograd step over GPT's trainable variables. */
  async trainStep(
    xs: tf.Tensor2D,
    ys: tf.Tensor3D,
    options?: {
      hooks?: readonly TrainingHook<"text">[];
      hookContext?: HookContext<"text">;
    },
  ): Promise<{ loss: number; accuracy: number }> {
    if (this.optimizer === undefined)
      throw new Error("GPTModel must be compiled before training");

    const weightUpdateStart = performance.now();
    const goldfishLoss = this.#goldfishLoss;
    const goldfishMask =
      goldfishLoss === undefined
        ? undefined
        : this.#buildGoldfishMask(xs, goldfishLoss);

    try {
      const metrics = await runTFJSStep({
        tfModel: this,
        optimizer: this.optimizer,
        xs,
        ys,
        computeDataLoss: (targets, logits) =>
          goldfishMask === undefined || goldfishLoss === undefined
            ? tf.losses.softmaxCrossEntropy(targets, logits)
            : this.#goldfishLossTensor(
                targets as tf.Tensor3D,
                logits,
                goldfishMask,
                goldfishLoss,
              ),
        hooks: options?.hooks,
        hookContext: options?.hookContext,
        postProcessGradients: (grads) => clipByGlobalNormObj(grads, 1),
      });

      const weightUpdateTime = performance.now() - weightUpdateStart;
      const memory = tf.memory().numBytes / 1024 / 1024 / 1024;
      debug(this.#debugMessage("training metrics: %O"), {
        round: options?.hookContext?.clientRound,
        epoch: options?.hookContext?.epoch,
        batch: options?.hookContext?.batch,
        loss: metrics.loss,
        memory,
        allocated: tf.memory().numTensors,
        processMemory: processMemory(),
        weightUpdateTime,
      });

      return metrics;
    } finally {
      goldfishMask?.dispose();
    }
  }

  #goldfishLossTensor(
    ys: tf.Tensor3D,
    logits: tf.Tensor | tf.Tensor[],
    goldfishMask: tf.Tensor2D,
    config: GoldfishLossConfig,
  ): tf.Scalar {
    if (Array.isArray(logits)) throw new Error("model outputs too many tensor");
    if (logits.rank !== 3) throw new Error("model outputs wrong shape");

    const tokenLosses = tf.neg(
      tf.sum(tf.mul(ys, tf.logSoftmax(logits as tf.Tensor3D, -1)), -1),
    );

    const supervisedMask =
      config.padTokenId === undefined
        ? goldfishMask
        : tf.mul(
            goldfishMask,
            tf.cast(
              tf.notEqual(tf.argMax(ys, -1), config.padTokenId),
              "float32",
            ),
          );

    const denominator = tf.maximum(tf.sum(supervisedMask), tf.scalar(1));
    return tf.div(tf.sum(tf.mul(tokenLosses, supervisedMask)), denominator);
  }

  #buildGoldfishMask(
    inputIds: tf.Tensor2D,
    config: GoldfishLossConfig,
  ): tf.Tensor2D {
    const rows = inputIds.arraySync();
    const mask = rows.map((row) =>
      row.map((_, targetOffset) => {
        const targetIndex = targetOffset + 1;
        const start = Math.max(0, targetIndex - config.h);
        const context = row.slice(start, targetIndex);
        return this.#hashTokenContext(context) % config.k === 0 ? 0 : 1;
      }),
    );

    return tf.tensor2d(mask, inputIds.shape, "float32");
  }

  /**
   * Computes a deterministic 32-bit FNV-1a-style hash of a token context.
   * Each token ID is mixed in little-endian byte order, followed by a separator
   * byte to preserve token boundaries. Goldfish uses the unsigned result modulo
   * `k` to consistently select which target-token losses to drop.
   */
  #hashTokenContext(tokens: number[]): number {
    let hash = 0x811c9dc5;

    for (const token of tokens) {
      hash ^= token & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (token >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (token >>> 16) & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (token >>> 24) & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= 0xff;
      hash = Math.imul(hash, 0x01000193);
    }

    return hash >>> 0;
  }
}
