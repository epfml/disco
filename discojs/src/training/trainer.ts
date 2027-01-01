import createDebug from "debug";
import { List, Range, Set } from "immutable";

import type { Client } from "#client/index";
import type { Batched, Dataset } from "#dataset/index";
import type {
  BatchLogs,
  EpochLogs,
  Model,
  ValidationMetrics,
} from "#models/index";
import type { Task } from "#task/index";
import type { DataFormat, DataType, Network } from "#types/index";
import * as async_iterator from "#utils/async_iterator";
import type { WeightsContainer } from "#weights/index";

import type {
  CommunicationTransform,
  HookContext,
  TrainingHook,
  TrainingPipeline,
} from "#training/hooks";
import { createTrainingPipeline } from "#training/pipeline";
import type { IterationTrainableTextModel } from "#training/types";

const debug = createDebug("discojs:training:trainer");

export interface RoundLogs {
  epochs: List<EpochLogs>;
  participants: number;
  preRoundValidation?: ValidationMetrics;
  postAggregationValidation?: ValidationMetrics;
}

class RoundHookContext<D extends DataType> implements HookContext<D> {
  #epoch?: number;
  #batchCount = 0;
  #snapshot?: WeightsContainer;
  #snapshotLocked = false;

  constructor(
    public readonly model: Model<D>,
    public readonly clientRound: number,
    public readonly sessionRound: number,
    /** Resolves the planned round count shared by all rounds of this training run. */
    public readonly getTotalClientRounds: () => Promise<number>,
  ) {}

  get epoch(): number | undefined {
    return this.#epoch;
  }

  get batch(): number | undefined {
    return undefined;
  }

  get batchCount(): number {
    return this.#batchCount;
  }

  setEpoch(epoch: number | undefined): void {
    this.#epoch = epoch;
  }

  addBatches(count: number): void {
    this.#batchCount += count;
  }

  lockSnapshot(): void {
    this.#snapshotLocked = true;
  }

  roundStartWeights(): WeightsContainer {
    if (this.#snapshot === undefined) {
      if (this.#snapshotLocked)
        throw new Error(
          "roundStartWeights() must be requested in onRoundBegin before local training begins",
        );
      this.#snapshot = this.model.weights.clone();
    }
    return this.#snapshot;
  }

  roundStartTrainableWeights(): WeightsContainer {
    // Use a zero-copy trainable view once the model exposes a trainable mask.
    return this.roundStartWeights();
  }

  dispose(): void {
    this.#snapshot?.dispose();
    this.#snapshot = undefined;
  }
}

/** Number of samples trained on during the given epochs. */
function countSamples(epochs: List<EpochLogs>): number {
  return epochs.reduce((sum, epoch) => sum + epoch.nbSamples, 0);
}

/** Train a model and exchange with others **/
export class Trainer<D extends DataType, N extends Network> {
  readonly #client: Client<N>;
  readonly #roundDuration: number;
  readonly #epochs: number;
  readonly #trainingHooks: readonly TrainingHook<D>[];
  readonly #communicationTransforms: readonly CommunicationTransform<D>[];
  #model: Model<D> | undefined;
  /** Tracks graceful stop requests for the current training run. */
  #training?: { stopRequested: boolean };
  /** Retains the current round's cleanup while its generator is suspended. */
  #activeRoundContext?: RoundHookContext<D>;
  readonly #roundIterations?: number;
  readonly #validationFrequency?: number;
  readonly #validationMode: "before" | "after" | "both";

  public get model(): Model<D> {
    if (this.#model === undefined)
      throw new Error("trainer's model has not been set");
    return this.#model;
  }

  public set model(model: Model<D>) {
    this.#model = model;
  }

  constructor(
    task: Task<D, N>,
    client: Client<N>,
    options?: Partial<TrainingPipeline<D>>,
  ) {
    this.#client = client;
    this.#roundDuration = task.trainingInformation.roundDuration;
    this.#epochs = task.trainingInformation.epochs;
    this.#roundIterations = task.trainingInformation.roundIterations;
    this.#validationFrequency = task.trainingInformation.validationFrequency;
    this.#validationMode = task.trainingInformation.validationMode ?? "before";

    const pipeline = createTrainingPipeline(task);
    this.#trainingHooks = [
      ...pipeline.trainingHooks,
      ...(options?.trainingHooks ?? []),
    ];
    // Task-derived transforms (e.g. DP) run last so earlier transforms cannot
    // alter calibrated sensitivity or noise bounds.
    this.#communicationTransforms = [
      ...(options?.communicationTransforms ?? []),
      ...pipeline.communicationTransforms,
    ];

    if (
      this.#roundIterations !== undefined &&
      (task.dataType !== "text" ||
        task.trainingInformation.tensorBackend !== "gpt")
    )
      throw new Error("roundIterations is only supported for GPT text tasks");

    if (
      this.#roundIterations !== undefined &&
      (!Number.isInteger(this.#roundIterations) || this.#roundIterations < 1)
    )
      throw new Error("roundIterations must be a positive integer");

    if (
      this.#validationFrequency !== undefined &&
      (!Number.isInteger(this.#validationFrequency) ||
        this.#validationFrequency < 0)
    )
      throw new Error("validationFrequency must be a non-negative integer");

    if (
      this.#roundIterations === undefined &&
      !Number.isInteger(this.#epochs / this.#roundDuration)
    )
      throw new Error(
        `round duration ${this.#roundDuration} doesn't divide number of epochs ${this.#epochs}`,
      );
  }

  /**
   * Hand the model over to the caller without disposing of the tensor
   *
   * @returns the model, undefined if it has not been set
   */
  releaseModel(): Model<D> | undefined {
    const model = this.#model;
    this.#model = undefined;
    return model;
  }

  /** Prevents the next round from starting while the caller finishes the active round. */
  stopTraining(): Promise<void> {
    if (this.#training !== undefined) this.#training.stopRequested = true;
    return Promise.resolve();
  }

  [Symbol.dispose](): void {
    const disposables = Set<TrainingHook<D> | CommunicationTransform<D>>([
      ...this.#trainingHooks,
      ...this.#communicationTransforms,
    ]);
    let hasError = false;
    let firstError: unknown;
    try {
      this.#activeRoundContext?.dispose();
      this.#activeRoundContext = undefined;
      for (const item of disposables) {
        try {
          item[Symbol.dispose]?.();
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
        }
      }
    } finally {
      this.#model?.[Symbol.dispose]();
      this.#model = undefined;
    }
    if (hasError) throw firstError;
  }

  async *train(
    dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): AsyncGenerator<
    AsyncGenerator<AsyncGenerator<BatchLogs, EpochLogs>, RoundLogs>,
    void
  > {
    debug("Start train");
    if (this.#training !== undefined)
      throw new Error(
        "training already running, stop it before launching a new one",
      );

    const training = { stopRequested: false };
    this.#training = training;
    try {
      const rounds =
        this.#roundIterations === undefined
          ? this.#runRoundsByEpoch(training, dataset, validationDataset)
          : this.#runRoundsByIteration(training, dataset, validationDataset);
      yield* rounds;
    } finally {
      this.#training = undefined;
    }
  }

  /**
   * Runs epoch-based training, aggregating after `roundDuration` complete
   * passes over the training dataset until the configured epochs are reached.
   */
  async *#runRoundsByEpoch(
    training: { readonly stopRequested: boolean },
    dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): AsyncGenerator<
    AsyncGenerator<AsyncGenerator<BatchLogs, EpochLogs>, RoundLogs>,
    void
  > {
    const totalClientRounds = Math.trunc(this.#epochs / this.#roundDuration);
    const getTotalClientRounds = () => Promise.resolve(totalClientRounds);

    debug("Run rounds");

    for (
      let round = 0;
      round < totalClientRounds && !training.stopRequested;
      round++
    ) {
      await this.#client.onRoundBeginCommunication();

      const roundGen = this.#executeRound(
        round,
        getTotalClientRounds,
        validationDataset,
        (preAggregationValidationDataset) =>
          Range(0, this.#roundDuration).map(
            () => () =>
              this.model.train(dataset, preAggregationValidationDataset),
          ),
      );
      try {
        yield roundGen;
      } finally {
        await roundGen.return(undefined as never);
      }
    }
  }

  /**
   * Runs iteration-based training, aggregating after `roundIterations`
   * batches while preserving the dataset iterator between rounds. A new
   * iterator is created only when the next configured epoch begins.
   */
  async *#runRoundsByIteration(
    training: { readonly stopRequested: boolean },
    dataset: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): AsyncGenerator<
    AsyncGenerator<AsyncGenerator<BatchLogs, EpochLogs>, RoundLogs>,
    void
  > {
    if (this.#roundIterations === undefined)
      throw new Error("roundIterations was not set");
    const roundIterations = this.#roundIterations;

    /* Cache the number of rounds when requested, to avoid iterating multiple times the whole dataset */
    let totalClientRounds: Promise<number> | undefined;
    const getTotalClientRounds = () =>
      /** Assign only if not yet cached */
      (totalClientRounds ??= dataset
        .size()
        .then((size) =>
          Math.max(1, Math.ceil(size / roundIterations) * this.#epochs),
        ));

    let round = 0;
    for (
      let epoch = 0;
      epoch < this.#epochs && !training.stopRequested;
      epoch++
    ) {
      const trainingIterator = dataset[Symbol.asyncIterator]();
      try {
        let next = await trainingIterator.next();
        while (next.done !== true && !training.stopRequested) {
          await this.#client.onRoundBeginCommunication();

          let firstBatch: Batched<DataFormat.ModelEncoded[D]> | undefined =
            next.value;
          let done = false;
          const prefixedIterator: AsyncIterator<
            Batched<DataFormat.ModelEncoded[D]>
          > = {
            next: async () => {
              if (firstBatch !== undefined) {
                const value = firstBatch;
                firstBatch = undefined;
                return { value, done: false };
              }

              return await trainingIterator.next();
            },
          };

          const roundGen = this.#executeRound(
            round,
            getTotalClientRounds,
            validationDataset,
            (preAggregationValidationDataset) => {
              const model = this
                .model as unknown as IterationTrainableTextModel;
              if (typeof model.trainNextBatches !== "function")
                throw new Error(
                  "model does not support iteration-based training",
                );

              return [
                () =>
                  model.trainNextBatches(
                    prefixedIterator as AsyncIterator<
                      Batched<DataFormat.ModelEncoded["text"]>
                    >,
                    roundIterations,
                    preAggregationValidationDataset as
                      | Dataset<Batched<DataFormat.ModelEncoded["text"]>>
                      | undefined,
                    (roundDone) => (done = roundDone),
                  ),
              ];
            },
          );
          try {
            yield roundGen;
          } finally {
            await roundGen.return(undefined as never);
          }

          round++;
          if (done || training.stopRequested) break;
          next = await trainingIterator.next();
        }
      } finally {
        await trainingIterator.return?.();
      }
    }
  }

  /**
   * Executes a single collaborative round: hook setup, pre-aggregation validation,
   * local training epochs/batches, communication transforms, weight exchange,
   * post-aggregation validation, and cleanup on both normal return and abort.
   */
  async *#executeRound(
    clientRound: number,
    getTotalClientRounds: () => Promise<number>,
    validationDataset: Dataset<Batched<DataFormat.ModelEncoded[D]>> | undefined,
    createEpochStarters: (
      preAggregationValidationDataset:
        | Dataset<Batched<DataFormat.ModelEncoded[D]>>
        | undefined,
    ) => Iterable<() => AsyncGenerator<BatchLogs, EpochLogs>>,
  ): AsyncGenerator<AsyncGenerator<BatchLogs, EpochLogs>, RoundLogs> {
    const roundValidationDataset = this.#shouldValidateRound(clientRound)
      ? validationDataset
      : undefined;
    const preAggregationValidationDataset =
      this.#shouldValidateBeforeAggregation()
        ? roundValidationDataset
        : undefined;
    const postAggregationValidationDataset =
      this.#shouldValidateAfterAggregation()
        ? roundValidationDataset
        : undefined;

    const roundCtx = new RoundHookContext(
      this.model,
      clientRound,
      this.#client.aggregator.round,
      getTotalClientRounds,
    );
    let epochsLogs = List<EpochLogs>();

    debug("Run round %d", clientRound);
    this.#activeRoundContext = roundCtx;

    try {
      for (const hook of this.#trainingHooks) {
        await hook.onRoundBegin?.(roundCtx);
      }

      if (this.#communicationTransforms.length > 0) {
        roundCtx.roundStartWeights();
      }
      roundCtx.lockSnapshot();

      const epochStarters = createEpochStarters(
        preAggregationValidationDataset,
      );

      // Before starting local training, validate the global model if configured.
      const preRoundValidation =
        preAggregationValidationDataset !== undefined
          ? await this.model.evaluate(preAggregationValidationDataset)
          : undefined;

      let epochIndex = 0;
      for (const startEpoch of epochStarters) {
        roundCtx.setEpoch(epochIndex);
        for (const hook of this.#trainingHooks) {
          await hook.onEpochBegin?.(roundCtx);
        }

        const [gen, epochLogsPromise] = async_iterator.split(startEpoch());
        let epochCompleted = false;
        let epochLogs: EpochLogs;
        try {
          yield gen;
          epochLogs = await epochLogsPromise;
          epochCompleted = true;
        } finally {
          if (!epochCompleted) await gen.return(undefined as never);
        }
        roundCtx.addBatches(epochLogs.batches.size);

        for (const hook of this.#trainingHooks) {
          await hook.onEpochEnd?.(epochLogs, roundCtx);
        }

        epochsLogs = epochsLogs.push(epochLogs);
        epochIndex++;
      }
      roundCtx.setEpoch(undefined);

      const participants = this.#client.nbOfParticipants;
      const postAggregationValidation = await this.#finishRoundCommunication(
        roundCtx,
        countSamples(epochsLogs),
        postAggregationValidationDataset,
      );

      for (const hook of this.#trainingHooks) {
        await hook.onRoundEnd?.(roundCtx);
      }

      return {
        epochs: epochsLogs,
        participants,
        preRoundValidation,
        postAggregationValidation,
      };
    } finally {
      if (this.#activeRoundContext === roundCtx)
        this.#activeRoundContext = undefined;
      roundCtx.dispose();
    }
  }

  #shouldValidateBeforeAggregation(): boolean {
    return this.#validationMode !== "after";
  }

  #shouldValidateAfterAggregation(): boolean {
    return this.#validationMode !== "before";
  }

  #shouldValidateRound(round: number): boolean {
    if (this.#validationFrequency === undefined) return true;
    if (this.#validationFrequency === 0) return false;
    return round % this.#validationFrequency === 0;
  }

  async #finishRoundCommunication(
    roundCtx: HookContext<D>,
    nbSamples: number,
    validationDataset?: Dataset<Batched<DataFormat.ModelEncoded[D]>>,
  ): Promise<ValidationMetrics | undefined> {
    const initialWeights = this.model.weights;
    let weightsToSend = initialWeights;

    try {
      for (const transform of this.#communicationTransforms) {
        if (transform.onBeforeCommunication === undefined) continue;
        const next = await transform.onBeforeCommunication(
          weightsToSend,
          roundCtx,
        );
        if (next !== weightsToSend) {
          if (weightsToSend !== initialWeights) weightsToSend.dispose();
          weightsToSend = next;
        }
      }

      const networkWeights = await this.#client.onRoundEndCommunication(
        weightsToSend,
        { nbSamples },
      );

      // Release pre-communication weights early before post-aggregation transforms allocate.
      if (weightsToSend !== initialWeights) {
        weightsToSend.dispose();
        weightsToSend = initialWeights;
      }

      let localWeights = networkWeights;
      try {
        for (const transform of this.#communicationTransforms) {
          if (transform.onAfterAggregation === undefined) continue;
          const next = await transform.onAfterAggregation(
            localWeights,
            roundCtx,
          );
          if (next !== localWeights) {
            if (localWeights !== networkWeights) localWeights.dispose();
            localWeights = next;
          }
        }

        this.model.weights = localWeights;
        // Pass unmodified global weights so local personalization transforms
        // (e.g. FedBN) do not leak into decentralized newcomer model sync.
        this.#client.finishRound(networkWeights);
      } finally {
        if (localWeights !== networkWeights) localWeights.dispose();
        networkWeights.dispose();
      }

      return validationDataset !== undefined
        ? await this.model.evaluate(validationDataset)
        : undefined;
    } finally {
      if (weightsToSend !== initialWeights) weightsToSend.dispose();
    }
  }
}
