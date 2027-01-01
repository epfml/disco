import type { Model, ModelMetadata } from "#models/index";
import type { DataType, DataFormat, Network } from "#types/index";
import type { Task } from "#task/index";
import type { Batched } from "#dataset/index";
import type { Aggregator } from "#aggregator/index";
import type { WeightsContainer } from "#weights/index";

import { Dataset } from "#dataset/index";
import type { Logger } from "#logging/index";
import { ConsoleLogger } from "#logging/index";
import type { BatchLogs, EpochLogs } from "#models/index";
import { getAggregator } from "#aggregator/index";
import { enumerate, split } from "#utils/async_iterator";
import { EventEmitter } from "#utils/event_emitter";

import * as clients from "#client/index";
import { preprocess, computeStandardizationStats } from "#processing/index";
import * as async_iterator from "#utils/async_iterator";
import type { GoldfishLossConfig } from "#models/implementations/gpt/config";
import type { CommunicationTransform, TrainingHook } from "#training/hooks";
import type { RoundLogs } from "#training/trainer";
import { Trainer } from "#training/trainer";
import type { RoundStatus, SummaryLogs } from "#training/types";
import createDebug from "debug";
const debug = createDebug("discojs:training:disco");

interface DiscoConfig<D extends DataType, N extends Network> {
  scheme: N;
  logger: Logger;
  debugLabel?: string;

  /**
   * keep preprocessed dataset in memory while training
   *
   * `Dataset` is cached anyway but this cache can get evicted.
   * if your system has enough memory to keep the whole preprocessed `Dataset` around,
   * you can switch this on to only do it once, trading memory for speed.
   */
  preprocessOnce: boolean;

  /** Optional programmatic local training hooks appended after task-configured hooks. */
  trainingHooks?: readonly TrainingHook<D>[];

  /** Optional programmatic communication transforms applied before task-configured transforms. */
  communicationTransforms?: readonly CommunicationTransform<D>[];
}

function buildSummaryLog(
  roundNum: number,
  epochNum: number,
  roundLogs: RoundLogs,
  epochLogs: EpochLogs,
): SummaryLogs {
  return {
    round: roundNum,
    epoch: epochNum,
    trainingLoss: epochLogs.training.loss,
    trainingAccuracy: epochLogs.training.accuracy,
    peakMemory: epochLogs.peakMemory,
    epochTime: epochLogs.epochTime,
    roundValidationLoss: roundLogs.preRoundValidation?.loss,
    roundValidationAccuracy: roundLogs.preRoundValidation?.accuracy,
    validationLoss: epochLogs.validation?.loss,
    validationAccuracy: epochLogs.validation?.accuracy,
    postAggregationValidationLoss: roundLogs.postAggregationValidation?.loss,
    postAggregationValidationAccuracy:
      roundLogs.postAggregationValidation?.accuracy,
  };
}

/**
 * Top-level class handling distributed training from a client's perspective. It is meant to be
 * a convenient object providing a reduced yet complete API that wraps model training and
 * communication with nodes.
 */
export class Disco<D extends DataType, N extends Network> extends EventEmitter<{
  status: RoundStatus;
  participants: number;
  /**
   * The model was synced to the latest global model.
   * The weights are lent to the listeners for the duration of the call,
   * clone them to keep them longer.
   */
  modelSynced: WeightsContainer | undefined;
}> {
  public readonly trainer: Trainer<D, N>;
  readonly #client: clients.Client<N>;
  readonly #stopController = new AbortController();
  readonly #logger: Logger;
  readonly #task: Task<D, N>;
  readonly #preprocessOnce: boolean;
  // Forwarded to compatible models to identify this client in debug output.
  readonly #debugLabel?: string;
  // Indicates the status of the Disco instance
  // Used to avoid closing an already closed Disco instance
  #closed: boolean;

  /**
   * Connect to the given task and get ready to train.
   *
   * @param task
   * @param clientConfig client to connect with or parameters on how to create one.
   * @param config the DiscoConfig
   */
  constructor(
    task: Task<D, N>,
    clientConfig:
      | clients.Client<N>
      | URL
      | { aggregator: Aggregator; url: URL },
    config: Partial<DiscoConfig<D, N>>,
  ) {
    super();
    const {
      scheme,
      logger,
      preprocessOnce,
      debugLabel,
      trainingHooks,
      communicationTransforms,
    } = {
      // cast as typescript is bad at generic
      scheme: task.trainingInformation.scheme as N,
      logger: new ConsoleLogger(),
      preprocessOnce: false,
      ...config,
    };

    let client;
    if (clientConfig instanceof clients.Client) {
      client = clientConfig;
    } else {
      let url, aggregator;
      if (clientConfig instanceof URL) {
        url = clientConfig;
        aggregator = getAggregator(task, { scheme });
      } else {
        ({ url, aggregator } = clientConfig);
      }
      client = clients.getClient(scheme, url, task, aggregator);
    }
    if (client.task !== task)
      throw new Error("client not setup for given task");

    this.#logger = logger;
    this.#preprocessOnce = preprocessOnce;
    this.#debugLabel = debugLabel;
    this.#client = client;
    this.#task = task;
    this.trainer = new Trainer(task, client, {
      trainingHooks,
      communicationTransforms,
    });

    // Simply propagate the training status events emitted by the client
    this.#client.on("status", (status) => this.emit("status", status));
    this.#client.on("participants", (nbParticipants) =>
      this.emit("participants", nbParticipants),
    );
    this.#client.on("modelSynced", (latestWeights) => {
      this.trainer.model.weights = latestWeights;
      this.emit("modelSynced", latestWeights);
    });
    this.#closed = false;
  }

  /** Train on dataset, yielding logs of every round. */
  async *trainByRound(
    dataset: Dataset<DataFormat.Raw[D]>,
  ): AsyncGenerator<RoundLogs> {
    for await (const round of this.train(dataset)) {
      const [roundGen, roundLogs] = async_iterator.split(round);
      for await (const epoch of roundGen) for await (const _ of epoch);
      yield await roundLogs;
    }
  }

  /** Train on dataset, yielding logs of every epoch. */
  async *trainByEpoch(
    dataset: Dataset<DataFormat.Raw[D]>,
  ): AsyncGenerator<EpochLogs> {
    for await (const round of this.train(dataset)) {
      for await (const epoch of round) {
        const [epochGen, epochLogs] = async_iterator.split(epoch);
        for await (const _ of epochGen);
        yield await epochLogs;
      }
    }
  }

  /** Train on dataset, yielding logs of every batch. */
  async *trainByBatch(
    dataset: Dataset<DataFormat.Raw[D]>,
    validationDataset?: Dataset<DataFormat.Raw[D]>,
  ): AsyncGenerator<BatchLogs> {
    for await (const round of this.train(dataset, validationDataset))
      for await (const epoch of round) yield* epoch;
  }

  /** Train on dataset, yielding summary logs */
  async *trainSummary(
    dataset: Dataset<DataFormat.Raw[D]>,
    validationDataset?: Dataset<DataFormat.Raw[D]>,
  ): AsyncGenerator<SummaryLogs> {
    for await (const [roundNum, round] of enumerate(
      this.train(dataset, validationDataset),
    )) {
      const [roundGen, roundLogsPromise] = async_iterator.split(round);

      const epochResults: Array<{ epochNum: number; epochLogs: EpochLogs }> =
        [];

      debug("Starting round %d", roundNum);

      for await (const [epochNum, epoch] of enumerate(roundGen)) {
        const [epochGen, epochLogsPromise] = async_iterator.split(epoch);
        for await (const _ of epochGen);
        const epochLogs = await epochLogsPromise;

        epochResults.push({ epochNum, epochLogs });
      }

      const roundLogs = await roundLogsPromise;

      for (const { epochNum, epochLogs } of epochResults) {
        yield buildSummaryLog(roundNum, epochNum, roundLogs, epochLogs);
      }
    }
  }

  /** Run whole train on dataset. */
  async trainFully(
    dataset: Dataset<DataFormat.Raw[D]>,
    validationDataset?: Dataset<DataFormat.Raw[D]>,
  ): Promise<void> {
    for await (const round of this.train(dataset, validationDataset))
      for await (const epoch of round) for await (const _ of epoch);
  }

  /**
   * Train on dataset, yield the nested steps.
   *
   * Don't forget to await the yielded generator otherwise nothing will progress.
   * If you don't care about the whole process, use one of the other train methods.
   **/
  async *train(
    dataset: Dataset<DataFormat.Raw[D]>,
    validationDataset?: Dataset<DataFormat.Raw[D]>,
  ): AsyncGenerator<
    AsyncGenerator<AsyncGenerator<BatchLogs, EpochLogs>, RoundLogs>
  > {
    this.#logger.success("Training started");

    // If a val dataset is not specified, split a ratio of the dataset for validation
    const [trainingDataset, validationDataset_, tabularMetadata] =
      validationDataset !== undefined
        ? await this.#preprocessDatasets(dataset, validationDataset)
        : await this.#preprocessSplitAndBatch(dataset);

    // the client fetches the latest weights upon connection
    debug("Connecting to client and fetching initial model...");
    // TODO unsafe cast
    this.trainer.model = (await this.#client.connect()) as Model<D>;
    this.#setModelDebugLabel(this.trainer.model);
    this.#setModelTrainingOptions(this.trainer.model);
    debug("Initial model fetched successfully");

    if (tabularMetadata !== undefined)
      this.trainer.model.metadata = tabularMetadata;

    // Finish startup before honoring Stop. Once the model belongs to the
    // trainer, cancellation can interrupt network waits without losing it.
    this.#stopController.signal.addEventListener(
      "abort",
      () => this.#client.requestStop(),
      { once: true },
    );
    if (this.#stopController.signal.aborted) this.#client.requestStop();

    for await (const [roundNum, round] of enumerate(
      this.trainer.train(trainingDataset, validationDataset_),
    )) {
      yield async function* (this: Disco<D, N>) {
        const [roundGen, roundLogsPromise] = split(round);
        const epochResults: Array<{
          epochNum: number;
          epochLogs: EpochLogs;
        }> = [];

        for await (const [epochNum, epoch] of enumerate(roundGen)) {
          const [epochGen, epochLogsPromise] = split(epoch);

          yield epochGen;
          const epochLogs = await epochLogsPromise;

          epochResults.push({ epochNum, epochLogs });
        }

        const roundLogs = await roundLogsPromise;
        this.#logger.success(
          [
            `Round: ${roundNum}`,
            `Initial round loss: ${roundLogs.preRoundValidation?.loss}`,
            `Initial round accuracy: ${roundLogs.preRoundValidation?.accuracy}`,
          ].join("\n"),
        );

        for (const { epochNum, epochLogs } of epochResults) {
          this.#logger.success(
            [
              `Round: ${roundNum}`,
              `  Epoch: ${epochNum}`,
              `    Training loss: ${epochLogs.training.loss}`,
              `    Training accuracy: ${epochLogs.training.accuracy}`,
              `    Peak memory: ${epochLogs.peakMemory}`,
              epochLogs.validation !== undefined
                ? `    Pre-aggregation validation loss: ${epochLogs.validation.loss}`
                : "",
              epochLogs.validation !== undefined
                ? `    Pre-aggregation validation accuracy: ${epochLogs.validation.accuracy}`
                : "",
            ].join("\n"),
          );
        }

        this.#logger.success(
          [
            `Round: ${roundNum}`,
            roundLogs.postAggregationValidation !== undefined
              ? `Post-aggregation loss: ${roundLogs.postAggregationValidation.loss}`
              : "",
            roundLogs.postAggregationValidation
              ? `Post-aggregation accuracy: ${roundLogs.postAggregationValidation.accuracy}`
              : "",
          ].join("\n"),
        );

        return roundLogs;
      }.bind(this)();
    }
    this.#logger.success("Training finished");
  }

  /** Interrupt network waits while keeping the model available to the caller. */
  requestStop(): void {
    this.#stopController.abort();
  }

  /**
   * Completely stops the ongoing training instance.
   * Disposes all tensors including the model,
   * call disco.trainer.releaseModel() if you need the model
   * after closing disco
   */
  async close(): Promise<void> {
    if (this.#closed) return;

    // Dispose the model tensor and the aggregator's buffered tensors
    try {
      await this.#client.disconnect();
    } finally {
      try {
        this.trainer[Symbol.dispose]();
      } finally {
        this.#client.aggregator.dispose();
        this.#closed = true;
      }
    }
  }

  #setModelDebugLabel(model: Model<D>): void {
    if (this.#debugLabel === undefined) return;

    const labeledModel = model as Model<D> & {
      setDebugLabel?: (label: string) => void;
    };

    labeledModel.setDebugLabel?.(this.#debugLabel);
  }

  #setModelTrainingOptions(model: Model<D>): void {
    if (this.#task.dataType !== "text") return;

    const configurableModel = model as Model<D> & {
      setGoldfishLoss?: (config: GoldfishLossConfig | undefined) => void;
      setLearningRate?: (learningRate: number) => void;
    };

    configurableModel.setGoldfishLoss?.(
      this.#task.trainingInformation.goldfishLoss,
    );
    if (this.#task.trainingInformation.goldfishLoss?.enabled === true) {
      const { k, h, padTokenId } = this.#task.trainingInformation.goldfishLoss;
      debug(
        `Using Goldfish loss with k=${k}, h=${h}` +
          (padTokenId === undefined ? "" : `, padTokenId=${padTokenId}`),
      );
    }
    if (this.#task.trainingInformation.learningRate !== undefined) {
      configurableModel.setLearningRate?.(
        this.#task.trainingInformation.learningRate,
      );
      debug(
        `Using GPT learning rate ${this.#task.trainingInformation.learningRate}`,
      );
    }
  }

  async #preprocessSplitAndBatch(
    dataset: Dataset<DataFormat.Raw[D]>,
  ): Promise<
    [
      Dataset<Batched<DataFormat.ModelEncoded[D]>>,
      Dataset<Batched<DataFormat.ModelEncoded[D]>> | undefined,
      ModelMetadata | undefined,
    ]
  > {
    const { batchSize, validationSplit } = this.#task.trainingInformation;

    // split raw tabular rows so that standardization stats
    // are fitted on the training part only
    if (this.#task.dataType === "tabular") {
      if (validationSplit === 0) return this.#preprocessDatasets(dataset);

      const [training, validation] = dataset.split(validationSplit);
      return this.#preprocessDatasets(training, validation);
    }

    let preprocessed = preprocess(this.#task, dataset);

    preprocessed = this.#preprocessOnce
      ? new Dataset(await arrayFromAsync(preprocessed))
      : preprocessed;
    if (validationSplit === 0)
      return [preprocessed.batch(batchSize).cached(), undefined, undefined];

    const [training, validation] = preprocessed.split(validationSplit);

    return [
      training.batch(batchSize).cached(),
      validation.batch(batchSize).cached(),
      undefined,
    ];
  }

  async #preprocessDatasets(
    trainingDataset: Dataset<DataFormat.Raw[D]>,
    validationDataset?: Dataset<DataFormat.Raw[D]>,
  ): Promise<
    [
      Dataset<Batched<DataFormat.ModelEncoded[D]>>,
      Dataset<Batched<DataFormat.ModelEncoded[D]>> | undefined,
      ModelMetadata | undefined,
    ]
  > {
    const { batchSize } = this.#task.trainingInformation;
    const tabularMetadata = await this.#fitTabularMetadata(trainingDataset);

    let preprocessedTraining = preprocess(
      this.#task,
      trainingDataset,
      tabularMetadata,
    );
    let preprocessedValidation =
      validationDataset !== undefined
        ? preprocess(this.#task, validationDataset, tabularMetadata)
        : undefined;

    if (this.#preprocessOnce) {
      preprocessedTraining = new Dataset(
        await arrayFromAsync(preprocessedTraining),
      );
      if (preprocessedValidation !== undefined)
        preprocessedValidation = new Dataset(
          await arrayFromAsync(preprocessedValidation),
        );
    }

    return [
      preprocessedTraining.batch(batchSize).cached(),
      preprocessedValidation?.batch(batchSize).cached(),
      tabularMetadata,
    ];
  }

  /**
   * Fit standardization stats of the numerical columns on the training rows
   *
   * @returns the model metadata, undefined for non-tabular tasks
   */
  async #fitTabularMetadata(
    trainingDataset: Dataset<DataFormat.Raw[D]>,
  ): Promise<ModelMetadata | undefined> {
    if (this.#task.dataType !== "tabular") return undefined;

    const { inputColumns, categoricalColumns } = this.#task.trainingInformation;
    const categorical = new Set(Object.keys(categoricalColumns ?? {}));
    const numericalColumns = inputColumns.filter(
      (column) => !categorical.has(column),
    );

    return {
      tabularStandardization: await computeStandardizationStats(
        trainingDataset as Dataset<DataFormat.Raw["tabular"]>,
        numericalColumns,
      ),
    };
  }
}

// Array.fromAsync not yet widely used (2024)
async function arrayFromAsync<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const ret: T[] = [];
  for await (const e of iter) ret.push(e);
  return ret;
}
