import { List, Map, Range } from "immutable";
import * as tf from "@tensorflow/tfjs";

import type { Dataset, Batched } from "#dataset/index";
import type { DataFormat, DataType } from "#types/index";
import { WeightsContainer } from "#weights/index";

import type { BatchLogs, ValidationMetrics } from "#models/logs";
import { Model } from "#models/model";
import type { ModelMetadata } from "#models/model";
import { EpochLogs } from "#models/logs";

// TFJS rewrites these compile() metric names in model.metricsNames and fit() history.
const TFJS_METRIC_ALIASES = Map<string, string>({
  acc: "accuracy",
  ce: "crossentropy",
});

function normalizeMetricName(name: string): string {
  return TFJS_METRIC_ALIASES.get(name) ?? name;
}

type Serialized<D extends DataType> = [D, tf.io.ModelArtifacts, ModelMetadata?];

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

  override async *train(
    trainingDataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): AsyncGenerator<BatchLogs, EpochLogs> {
    let batchesLogs = List<BatchLogs>();
    let epochTime = performance.now();
    for await (const [batch, batchNumber] of trainingDataset.zip(
      Range(0, Number.POSITIVE_INFINITY),
    )) {
      const batchLogs = {
        batch: batchNumber,
        ...(await this.#runBatch(batch)),
      };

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
  ): Promise<Omit<BatchLogs, "batch">> {
    const { xs, ys } = this.#batchToTF(batch);

    try {
      const { history } = await this.model.fit(xs, ys, {
        epochs: 1,
        verbose: 0, // don't pollute
      });

      const { loss: losses, ...rawMetrics } = history;
      if (
        losses === undefined ||
        typeof losses[0] !== "number" ||
        Number.isNaN(losses[0])
      )
        throw new Error("training loss is undefined or NaN");

      const metrics = Map<string, number>().withMutations((map) => {
        for (const [name, values] of Object.entries(rawMetrics)) {
          const value = values[0];
          if (typeof value !== "number" || Number.isNaN(value))
            throw new Error(`training metric "${name}" is undefined or NaN`);
          map.set(normalizeMetricName(name), value);
        }
      });

      return {
        loss: losses[0],
        metrics,
        memoryUsage: tf.memory().numBytes / 1024 / 1024 / 1024,
      };
    } finally {
      xs.dispose();
      ys.dispose();
    }
  }

  override async evaluate(
    dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): Promise<ValidationMetrics> {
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

    const loss = metricToValue.get("loss");
    if (loss === undefined)
      throw new Error("evaluation loss metric is missing");

    return {
      loss,
      metrics: metricToValue.delete("loss").mapKeys(normalizeMetricName),
    };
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
