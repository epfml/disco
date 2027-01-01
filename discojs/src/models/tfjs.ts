import { List, Map, Set } from "immutable";
import * as tf from "@tensorflow/tfjs";

import type { Dataset, Batched } from "#dataset/index";
import type { DataFormat, DataType } from "#types/index";
import { WeightsContainer } from "#weights/index";

import type { BatchLogs } from "#models/logs";
import { EpochLogs } from "#models/logs";
import type {
  HookContext,
  ModelMetadata,
  TrainOptions,
  TrainingHook,
} from "#models/model";
import { Model } from "#models/model";
import {
  resolveCompiledAccuracy,
  resolveCompiledLoss,
  runTFJSStep,
  setOptimizerLearningRate,
  withBatchContext,
} from "#models/tfjs_step";

type Serialized<D extends DataType> = [D, tf.io.ModelArtifacts, ModelMetadata?];
type LossFn = (yTrue: tf.Tensor, yPred: tf.Tensor) => tf.Tensor;

/** TensorFlow JavaScript model with standard training */
export class TFJS<D extends "image" | "tabular"> extends Model<D> {
  /** Wrap the given trainable model */
  constructor(
    public readonly datatype: D,
    private readonly model: tf.LayersModel,
    metadata?: ModelMetadata,
  ) {
    super();
    this.metadata = metadata;

    if (model.loss === undefined) {
      throw new Error("TFJS models need to be compiled to be used");
    }
    if (model.outputs.length !== 1)
      throw new Error("only support single output model");
  }

  override get weights(): WeightsContainer {
    return new WeightsContainer(this.model.weights.map((w) => w.read()));
  }

  override set weights(ws: WeightsContainer) {
    this.model.setWeights(ws.weights);
  }

  override get trainableMask(): readonly boolean[] {
    const trainable = Set(this.model.trainableWeights);
    return this.model.weights.map((w) => trainable.has(w));
  }

  override setLearningRate(lr: number): void {
    if (this.model.optimizer === undefined)
      throw new Error("TFJS model optimizer is not compiled");
    setOptimizerLearningRate(this.model.optimizer, lr);
  }

  override async *train(
    trainingDataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    options?: TrainOptions<D>,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    const computeDataLoss = resolveCompiledLoss(this.model);
    const computeAccuracy = resolveCompiledAccuracy(this.model);
    const maxBatches = options?.maxBatches;
    const hooks = options?.hooks ?? [];
    const baseCtx = options?.hookContext;
    if (hooks.length > 0 && baseCtx === undefined)
      throw new Error(
        "hookContext is required when training hooks are provided",
      );

    let batchesLogs = List<BatchLogs>();
    let epochTime = performance.now();
    const iter = trainingDataset[Symbol.asyncIterator]();

    for (
      let batchIndex = 0;
      maxBatches === undefined || batchIndex < maxBatches;
      batchIndex++
    ) {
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

      const batchLogs = await this.#runBatch(
        next.value,
        computeDataLoss,
        computeAccuracy,
        hooks,
        batchCtx,
      );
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

    epochTime = performance.now() - epochTime;
    const validation =
      validationDataset && (await this.evaluate(validationDataset));
    return new EpochLogs(batchesLogs, epochTime, validation);
  }

  async #runBatch(
    batch: Batched<DataFormat.ModelEncoded[D]>,
    computeDataLoss: LossFn,
    computeAccuracy: LossFn | undefined,
    hooks: readonly TrainingHook<D>[],
    hookContext?: HookContext<D>,
  ): Promise<BatchLogs> {
    if (this.model.optimizer === undefined)
      throw new Error("TFJS model must be compiled with an optimizer");

    const { xs, ys } = this.#batchToTF(batch);

    try {
      const { loss, accuracy } = await runTFJSStep({
        tfModel: this.model,
        optimizer: this.model.optimizer,
        xs,
        ys,
        computeDataLoss,
        computeAccuracy,
        hooks,
        hookContext,
      });

      if (
        Number.isNaN(loss) ||
        (computeAccuracy !== undefined && Number.isNaN(accuracy))
      )
        throw new Error("training loss or accuracy is undefined or NaN");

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
    dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): Promise<Record<"accuracy" | "loss", number>> {
    const evaluation = await this.model.evaluateDataset(
      tf.data.generator(
        async function* (this: TFJS<D>) {
          yield* dataset.map((batch) => this.#batchToTF(batch));
        }.bind(this),
      ),
    );
    let metricToValue: Map<string, number>;
    try {
      metricToValue = Map(
        List(this.model.metricsNames).zip(
          Array.isArray(evaluation)
            ? List(await Promise.all(evaluation.map((t) => t.data())))
            : List.of(await evaluation.data()),
        ),
      ).map((values) => {
        if (values.length !== 1) throw new Error("more than one metric value");
        return values[0];
      });
    } finally {
      tf.dispose(evaluation);
    }

    const [accuracy, loss] = [
      metricToValue.get("acc"),
      metricToValue.get("loss"),
    ];
    if (accuracy === undefined || loss === undefined)
      throw new Error("some needed metrics are missing");

    return { accuracy, loss };
  }

  override async predict(
    batch: Batched<DataFormat.ModelEncoded[D][0]>,
  ): Promise<Batched<DataFormat.ModelEncoded[D][1]>> {
    async function cleanupPredicted(y: tf.Tensor1D): Promise<number> {
      // Binary classification if single output, multi-class otherwise
      // Multi-label classification is not supported
      const predicted = tf.tidy(() =>
        y.shape[0] === 1 ? y.greaterEqual(tf.scalar(0.5)) : y.argMax(),
      );
      try {
        return (await predicted.data())[0];
      } finally {
        predicted.dispose();
      }
    }

    const xs = this.#batchWithoutLabelToTF(batch);
    let prediction: tf.Tensor | tf.Tensor[];
    try {
      prediction = this.model.predict(xs);
    } finally {
      tf.dispose(xs);
    }

    try {
      if (Array.isArray(prediction))
        throw new Error(
          "prediction yield many Tensors but should have only returned one",
        );
      if (prediction.rank !== 2)
        throw new Error("unexpected batched prediction shape");

      const ys = tf.unstack(prediction);
      try {
        return List(
          await Promise.all(
            ys.map((y) =>
              cleanupPredicted(
                // cast as unstack reduce by one the rank
                y as tf.Tensor1D,
              ),
            ),
          ),
        );
      } finally {
        tf.dispose(ys);
      }
    } finally {
      tf.dispose(prediction);
    }
  }

  static async deserialize<D extends "image" | "tabular">([
    datatype,
    artifacts,
    metadata,
  ]: Serialized<D>): Promise<TFJS<D>> {
    const model = await tf.loadLayersModel({
      load: () => Promise.resolve(artifacts),
    });
    try {
      return new this(datatype, model, metadata);
    } catch (e) {
      // constructor validation failed, don't leak the loaded weights
      model.dispose();
      model.optimizer?.dispose();
      throw e;
    }
  }

  async serialize(): Promise<Serialized<D>> {
    let resolveArtifacts: (_: tf.io.ModelArtifacts) => void;
    const ret = new Promise<tf.io.ModelArtifacts>((resolve) => {
      resolveArtifacts = resolve;
    });

    await this.model.save(
      {
        save: (artifacts) => {
          resolveArtifacts(artifacts);
          return Promise.resolve({
            modelArtifactsInfo: {
              dateSaved: new Date(),
              modelTopologyType: "JSON",
            },
          });
        },
      },
      {
        includeOptimizer: true, // keep model compiled
      },
    );

    // omit metadata when absent, msgpack would encode an undefined entry as null
    return this.metadata !== undefined
      ? [this.datatype, await ret, this.metadata]
      : [this.datatype, await ret];
  }

  dispose(): void {
    this.model.dispose();
    // Optimizer should also be disposed
    this.model.optimizer?.dispose();
  }

  /**
   * extract wrapped model
   *
   * @deprecated use `Model` instead of relying on tf specifics
   */
  extract(): tf.LayersModel {
    return this.model;
  }

  #batchToTF(
    batch: Batched<DataFormat.ModelEncoded[D]>,
  ): Record<"xs" | "ys", tf.Tensor> {
    const outputSize = tf.util.sizeFromShape(
      this.model.outputShape.map((dim) => {
        if (Array.isArray(dim))
          throw new Error("TODO support multiple outputs");
        return dim ?? 1;
      }),
    );

    switch (this.datatype) {
      case "image": {
        // cast as typescript doesn't reduce generic type
        const b = batch as Batched<DataFormat.ModelEncoded["image"]>;

        return tf.tidy(() => ({
          xs: tf.stack(
            b
              .map(([image]) =>
                tf.tensor3d(
                  image.data,
                  [image.width, image.height, 3],
                  "float32",
                ),
              )
              .toArray(),
          ),
          ys: tf.stack(
            b
              .map(([_, label]) => tf.oneHot(label, outputSize, 1, 0, "int32"))
              .toArray(),
          ),
        }));
      }
      case "tabular": {
        // cast as typescript doesn't reduce generic type
        const b = batch as Batched<DataFormat.ModelEncoded["tabular"]>;

        return tf.tidy(() => ({
          xs: tf.stack(
            b.map(([inputs, _]) => tf.tensor1d(inputs.toArray())).toArray(),
          ),
          ys: tf.stack(b.map(([_, output]) => tf.tensor1d([output])).toArray()),
        }));
      }
    }

    const _: never = this.datatype;
    throw new Error("should never happen");
  }

  #batchWithoutLabelToTF(
    batch: Batched<DataFormat.ModelEncoded[D][0]>,
  ): tf.Tensor {
    switch (this.datatype) {
      case "image": {
        // cast as typescript doesn't reduce generic type
        const b = batch as Batched<DataFormat.ModelEncoded["image"][0]>;

        return tf.tidy(() =>
          tf.stack(
            b
              .map((image) =>
                tf.tensor3d(
                  image.data,
                  [image.width, image.height, 3],
                  "float32",
                ),
              )
              .toArray(),
          ),
        );
      }
      case "tabular": {
        // cast as typescript doesn't reduce generic type
        const b = batch as Batched<DataFormat.ModelEncoded["tabular"][0]>;

        return tf.tidy(() =>
          tf.stack(b.map((inputs) => tf.tensor1d(inputs.toArray())).toArray()),
        );
      }
    }

    const _: never = this.datatype;
    throw new Error("should never happen");
  }
}
