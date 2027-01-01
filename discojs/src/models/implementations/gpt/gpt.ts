/**
 * Source: https://github.com/zemlyansky/gpt-tfjs and https://github.com/karpathy/build-nanogpt
 * With modifications from @peacefulotter, @lukemovement and the Disco team
 **/
import createDebug from "debug";
import { List, Set } from "immutable";
import * as tf from "@tensorflow/tfjs";

import { WeightsContainer } from "#weights/index";
import type { Dataset, Batched } from "#dataset/index";
import type { DataFormat } from "#types/index";

import type { BatchLogs } from "#models/logs";
import { EpochLogs } from "#models/logs";
import type { HookContext, TrainOptions, TrainingHook } from "#models/model";
import { Model } from "#models/model";
import { withBatchContext } from "#models/tfjs_step";
import { GPTModel } from "#models/implementations/gpt/model";
import evaluate from "#models/implementations/gpt/evaluate";
import { DefaultGPTConfig } from "#models/implementations/gpt/config";
import type {
  GPTConfig,
  GoldfishLossConfig,
} from "#models/implementations/gpt/config";
import { DefaultGenerationConfig } from "#models/generation";
import type { GenerationConfig } from "#models/generation";

const debug = createDebug("discojs:models:gpt");

export type GPTSerialization = {
  weights: WeightsContainer;
  config?: GPTConfig;
};

export class GPT extends Model<"text"> {
  readonly datatype = "text" as const;
  private readonly model: GPTModel;

  readonly #contextLength: number;
  readonly #maxBatchCount: number;
  readonly #vocabSize: number;

  constructor(
    partialConfig?: Partial<GPTConfig>,
    layersModel?: tf.LayersModel,
  ) {
    super();

    const model = new GPTModel(partialConfig, layersModel);
    model.compile();
    this.model = model;

    this.#contextLength =
      partialConfig?.contextLength ?? DefaultGPTConfig.contextLength;
    this.#maxBatchCount = partialConfig?.maxIter ?? DefaultGPTConfig.maxIter;
    this.#vocabSize = partialConfig?.vocabSize ?? DefaultGPTConfig.vocabSize;
  }

  override setDebugLabel(label: string): void {
    this.model.setDebugLabel(label);
  }

  setGoldfishLoss(config: GoldfishLossConfig | undefined): void {
    this.model.setGoldfishLoss(config);
  }

  override setLearningRate(lr: number): void {
    this.model.setLearningRate(lr);
  }

  override get trainableMask(): readonly boolean[] {
    const trainable = Set(this.model.trainableWeights);
    return this.model.weights.map((w) => trainable.has(w));
  }

  /**
   * Trains the GPT model batch by batch, yielding logs per batch so training can
   * be stopped cleanly and wrapped with local `TrainingHook` callbacks.
   */
  override async *train(
    trainingDataset: Dataset<Batched<DataFormat.ModelEncoded["text"]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded["text"]>>,
    options?: TrainOptions<"text">,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    const maxBatches = options?.maxBatches ?? this.#maxBatchCount;
    const hooks = options?.hooks ?? [];
    const baseCtx = options?.hookContext;
    if (hooks.length > 0 && baseCtx === undefined)
      throw new Error(
        "hookContext is required when training hooks are provided",
      );

    let batchesLogs = List<BatchLogs>();
    let epochTime = performance.now();
    const iter = trainingDataset[Symbol.asyncIterator]();

    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex++) {
      const next = await iter.next();
      if (next.done === true) break;

      const batchCtx =
        baseCtx !== undefined
          ? withBatchContext(
              baseCtx,
              batchIndex,
              baseCtx.batchCount + batchIndex,
            )
          : undefined;
      if (batchCtx !== undefined) {
        for (const hook of hooks) {
          await hook.onBatchBegin?.(batchCtx);
        }
      }

      const batchLogs = await this.#runBatch(next.value, hooks, batchCtx);
      if (baseCtx !== undefined) {
        const afterBatchCtx = withBatchContext(
          baseCtx,
          batchIndex,
          baseCtx.batchCount + batchIndex + 1,
        );
        for (const hook of hooks) {
          await hook.onBatchEnd?.(batchLogs, afterBatchCtx);
        }
      }

      yield batchLogs;
      batchesLogs = batchesLogs.push(batchLogs);
    }

    const validation =
      validationDataset && (await this.evaluate(validationDataset));
    epochTime = performance.now() - epochTime;

    return new EpochLogs(batchesLogs, epochTime, validation);
  }

  async #runBatch(
    batch: Batched<DataFormat.ModelEncoded["text"]>,
    hooks: readonly TrainingHook<"text">[],
    hookContext?: HookContext<"text">,
  ): Promise<BatchLogs> {
    const { xs, ys } = this.#batchToTF(batch);

    try {
      const { loss, accuracy } = await this.model.trainStep(xs, ys, {
        hooks,
        hookContext,
      });
      if (Number.isNaN(loss))
        throw new Error("training loss is undefined or NaN");

      return {
        accuracy,
        loss,
        memoryUsage: tf.memory().numBytes / 1024 / 1024 / 1024,
        nbSamples: batch.size,
      };
    } finally {
      xs.dispose();
      ys.dispose();
    }
  }

  override async evaluate(
    dataset: Dataset<Batched<DataFormat.ModelEncoded["text"]>>,
  ): Promise<Record<"accuracy" | "loss", number>> {
    const evaluation = await evaluate(
      this.model,
      tf.data.generator(
        async function* (this: GPT) {
          yield* dataset.map((batch) => this.#batchToTF(batch));
        }.bind(this),
      ),
      this.config.maxEvalBatches,
    );

    return {
      accuracy: evaluation.val_acc,
      loss: evaluation.val_loss,
    };
  }

  #batchToTF(batch: Batched<DataFormat.ModelEncoded["text"]>): {
    xs: tf.Tensor2D;
    ys: tf.Tensor3D;
  } {
    return tf.tidy(() => ({
      xs: tf.stack(
        batch.map(([line]) => tf.tensor1d(line.toArray(), "int32")).toArray(),
      ) as tf.Tensor2D, // cast as stack doesn't type
      ys: tf.stack(
        batch
          .map(([line, next]) =>
            tf.oneHot(line.shift().push(next).toArray(), this.#vocabSize),
          )
          .toArray(),
      ) as tf.Tensor3D, // cast as oneHot/stack doesn't type
    }));
  }

  override async predict(
    batch: Batched<DataFormat.ModelEncoded["text"][0]>,
    options?: Partial<GenerationConfig>,
  ): Promise<Batched<DataFormat.ModelEncoded["text"][1]>> {
    // overwrite default with user config
    const config = Object.assign({}, DefaultGenerationConfig, options);

    return List(
      await Promise.all(
        batch.map((tokens) => this.#predictSingle(tokens, config)),
      ),
    );
  }

  /**
   * Generate the next token after the input sequence.
   * In other words, takes an input tensor of shape (prompt length T) and returns a tensor of shape (T+1)
   *
   * @param token input tokens of shape (T,). T is truncated to the model's context length
   * @param config generation config: temperature, doSample, topk
   * @returns the next token predicted by the model
   */
  async #predictSingle(
    tokens: DataFormat.ModelEncoded["text"][0],
    config: GenerationConfig,
  ): Promise<DataFormat.ModelEncoded["text"][1]> {
    // slice input tokens if longer than context length
    tokens = tokens.slice(-this.#contextLength);

    const logits = tf.tidy(() => {
      const input = tf
        .tensor1d(tokens.toArray(), "int32")
        .expandDims<tf.Tensor2D>(0);
      const output = this.model.predict(input);
      if (Array.isArray(output))
        throw new Error("The model outputs too multiple values");
      if (output.rank !== 3) throw new Error("The model outputs wrong shape");
      return output.squeeze<tf.Tensor2D>([0]);
    });

    const probs = tf.tidy(() =>
      logits
        .slice([logits.shape[0] - 1])
        .squeeze<tf.Tensor1D>([0])
        .div<tf.Tensor1D>(
          config.doSample && config.temperature > 0 ? config.temperature : 1,
        )
        .softmax(),
    );
    logits.dispose();

    const next = tf.tidy(() => {
      if (config.doSample) {
        // returns topk biggest values among the `vocab_size` probabilities and the corresponding tokens indices
        // both shapes are (config.topk,)
        const { values: topkProbs, indices: topkTokens } = tf.topk(
          probs,
          config.topk,
        );
        // sample an index from the top-k probabilities
        // e.g. [[0.1, 0.4, 0.3], [0.1, 0.2, 0.5]] -> [[1], [2]]
        // note: multinomial does not need the input to sum to 1
        const selectedIndices = tf.multinomial(
          topkProbs,
          1,
          config.seed,
          false,
        ); // (B, )
        // return the corresponding token from the sampled indices (one per sequence in the batch).
        // if for some reason the probabilities are NaN, selectedIndices will be out of bounds
        return topkTokens.gather(selectedIndices).squeeze<tf.Scalar>([0]); // (1)
      } else {
        // greedy decoding: return the token with the highest probability
        return probs.argMax<tf.Scalar>();
      }
    });
    probs.dispose();

    try {
      return await next.array();
    } finally {
      next.dispose();
    }
  }

  get config(): Required<GPTConfig> {
    return this.model.getGPTConfig;
  }
  override get weights(): WeightsContainer {
    return new WeightsContainer(this.model.weights.map((w) => w.read()));
  }

  override set weights(ws: WeightsContainer) {
    this.model.setWeights(ws.weights);
  }

  static deserialize(data: GPTSerialization): Model<"text"> {
    const model = new GPT(data.config);
    model.weights = data.weights;
    return model;
  }

  serialize(): GPTSerialization {
    return {
      weights: this.weights,
      config: this.config,
    };
  }
  extract(): tf.LayersModel {
    return this.model;
  }

  dispose(): void {
    if (this.model.optimizer !== undefined) {
      this.model.optimizer.dispose();
    }
    const disposeResults = this.model.dispose();
    if (disposeResults.refCountAfterDispose > 0)
      debug("model not disposed correctly: %o", disposeResults);
  }
}
