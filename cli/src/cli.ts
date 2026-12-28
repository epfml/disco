// speed things up TODO how to avoid the need to import it
import "@tensorflow/tfjs-node";
import * as tf from "@tensorflow/tfjs";

import { List, Range } from "immutable";
import fs from "node:fs/promises";
import { createWriteStream, existsSync } from "node:fs";
import path from "node:path";
import createDebug from "debug";
import type {
  DataFormat,
  DataType,
  SummaryLogs,
  Task,
  TaskProvider,
  Network,
  Model,
  ModelMetadata,
} from "@epfml/discojs";
import {
  Dataset,
  Disco,
  getAggregator,
  getClient,
  preprocess,
  pushTask,
  WeightsContainer,
} from "@epfml/discojs";

import { saveModelToDisk } from "@epfml/discojs-node";
import { getTaskData, loadCSVData } from "./data.js";
import { args } from "./args.js";
import { makeUserLogFile } from "./user_log.js";
import type { UserLogFile } from "./user_log.js";

const debug = createDebug("cli:main");

let checkpointQueue = Promise.resolve();

function getOutputDir(): string {
  return args.outputPath ?? path.join(".", `${args.testID}`);
}

/** Save weights as a float32 array */
async function saveWeights(
  weights: WeightsContainer,
  file: string,
): Promise<void> {
  const values = await Promise.all(weights.weights.map((w) => w.data()));
  await fs.writeFile(
    file,
    Buffer.concat(
      values.map((v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength)),
    ),
  );
}

/** Load weights saved by saveWeights */
async function loadWeights<D extends DataType>(
  model: Model<D>,
  file: string,
): Promise<WeightsContainer> {
  const values = new Float32Array(
    new Uint8Array(await fs.readFile(file)).buffer,
  );
  let offset = 0;
  return new WeightsContainer(
    model.weights.weights.map((w) => {
      offset += w.size;
      return tf.tensor(values.subarray(offset - w.size, offset), w.shape);
    }),
  );
}

function runGarbageCollection(label: string): void {
  const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
  if (gc === undefined) {
    debug(
      "%s skipped explicit GC because node was not started with --expose-gc",
      label,
    );
    return;
  }
  gc();
}

async function saveClientModelCheckpoint(
  model: Model<DataType>,
  userIndex: number,
  round: number,
): Promise<void> {
  const checkpointDir = path.join(
    getOutputDir(),
    "checkpoints",
    `round_${round}`,
  );
  const checkpointFileName = `client${userIndex}_model.json`;

  await saveModelToDisk(model, checkpointDir, checkpointFileName);
  console.log(
    `Checkpoint saved for client ${userIndex} round ${round} at ${checkpointDir}/${checkpointFileName}`,
  );
}

async function enqueueClientModelCheckpoint(
  model: Model<DataType>,
  userIndex: number,
  round: number,
): Promise<void> {
  const save = checkpointQueue.then(() =>
    saveClientModelCheckpoint(model, userIndex, round),
  );
  checkpointQueue = save.catch(() => undefined);
  await save;
}

async function runUser<D extends DataType, N extends Network>(
  task: Task<D, N>,
  url: URL,
  data: Dataset<DataFormat.Raw[D]>,
  validationData: Dataset<DataFormat.Raw[D]> | undefined,
  userIndex: number,
  numberOfUsers: number,
): Promise<List<SummaryLogs>> {
  debug(`Starting runUser for client ${userIndex}`);
  const trainingScheme = task.trainingInformation.scheme as N;
  const aggregator = getAggregator(task);
  const client = getClient(trainingScheme, url, task, aggregator);
  const disco = new Disco(task, client, {
    scheme: trainingScheme,
    preprocessOnce: true,
    debugLabel: `client${userIndex}`,
  });

  const dir = getOutputDir();
  await fs.mkdir(dir, { recursive: true });

  // Save the models of each round in round_models/:
  // client<i>_<r>: model of client i after the local training of round r, before aggregation
  // global_<r>: global model after the aggregation of round r, global_init: initial model (client 0)
  if (args.saveRoundModels) {
    const roundModels = path.join(dir, "round_models");
    await fs.mkdir(roundModels, { recursive: true });

    let round = 0;
    const begin = client.onRoundBeginCommunication.bind(client);
    const end = client.onRoundEndCommunication.bind(client);
    client.onRoundBeginCommunication = async () => {
      if (userIndex === 0 && round === 0)
        await saveWeights(
          disco.trainer.model.weights,
          path.join(roundModels, "global_init.bin"),
        );
      return begin();
    };
    client.onRoundEndCommunication = async (weights, stats) => {
      await saveWeights(
        weights,
        path.join(roundModels, `client${userIndex}_${round}.bin`),
      );
      // the stats hold the number of samples the weighted aggregation needs
      const global = await end(weights, stats); // Get the aggregated global model after the round
      if (userIndex === 0)
        await saveWeights(
          global,
          path.join(roundModels, `global_${round}.bin`),
        );
      round++;
      return global;
    };
  }
  const streamPath = path.join(dir, `client${userIndex}_local_log.jsonl`);

  const finalLog: SummaryLogs[] = [];
  // create a write stream that saves learning logs during the train
  let jsonStream: ReturnType<typeof createWriteStream> | null = null;

  if (args.saveLogs) {
    jsonStream = createWriteStream(streamPath, { flags: "w" });
  }

  try {
    debug(`Starting training for client ${userIndex}`);
    const trainStart = Date.now();
    let lastCheckpointRound: number | undefined = undefined;

    for await (const log of disco.trainSummary(data, validationData)) {
      finalLog.push(log);

      if (jsonStream) {
        jsonStream.write(JSON.stringify(log) + "\n");
      }

      if (args.saveCheckpoints && lastCheckpointRound !== log.round) {
        await enqueueClientModelCheckpoint(
          disco.trainer.model,
          userIndex,
          log.round,
        );
        runGarbageCollection(
          `client ${userIndex} round ${log.round} checkpoint`,
        );
        lastCheckpointRound = log.round;
      }
    }
    debug(`Training took ${Date.now() - trainStart}ms for client ${userIndex}`);

    await new Promise((res, _) => setTimeout(() => res("timeout"), 1000)); // Wait for other peers to finish
    // Save the trained model if requested
    if (args.saveModel) {
      const modelDir = path.join(getOutputDir(), "models");
      const modelFileName = `client${userIndex}_model.json`;
      await saveModelToDisk(disco.trainer.model, modelDir, modelFileName);
      runGarbageCollection(`client ${userIndex} final model save`);
      console.log(
        `Model saved for client ${userIndex} at ${modelDir}/${modelFileName}`,
      );
    }
    // saving the entire per-user logs
    if (args.saveLogs) {
      const finalPath = path.join(dir, `client${userIndex}_local_log.json`);

      const clientId =
        trainingScheme === "local" ? `local-client-${userIndex}` : client.ownId;
      const userLog: UserLogFile = makeUserLogFile(
        task,
        numberOfUsers,
        userIndex,
        clientId,
        finalLog,
      );

      await fs.writeFile(finalPath, JSON.stringify(userLog, null, 2));
    }

    return List(finalLog);
  } catch (err) {
    console.error(`Run user failed for client ${userIndex}: `, err);
    throw err;
  } finally {
    try {
      if (jsonStream) {
        jsonStream.end();

        await new Promise<void>((resolve, reject) => {
          jsonStream.once("finish", resolve);
          jsonStream.once("error", reject);
        });
      }
    } catch (err) {
      console.error(
        `failed to close log stream for client ${userIndex}: `,
        err,
      );
    }

    try {
      await disco.close();
    } catch (err) {
      console.error(`failed to close disco for client ${userIndex}: `, err);
    }
  }
}

async function main<D extends DataType, N extends Network>(
  provider: TaskProvider<D, N>,
  numberOfUsers: number,
): Promise<void> {
  const task = await provider.getTask();
  console.log(`Test ID: ${args.testID}`);
  console.log(
    `Started ${task.trainingInformation.scheme} training of ${task.id}`,
  );
  console.log({ args });

  // With partitioned data, client i trains on client_<i>/train.csv
  // and validates on client_<i>/val.csv of the dataset path
  const clientCSV = (i: number, split: "train" | "val") =>
    path.join(args.datasetPath ?? "", `client_${i}`, `${split}.csv`); // true if the split exists under the dataset path for client i
  const partitioned = existsSync(clientCSV(0, "train"));

  const dataSplits = await Promise.all(
    Range(0, numberOfUsers).map(async (i) =>
      partitioned
        ? loadCSVData(task.dataType, clientCSV(i, "train"))
        : getTaskData(task.id, i, numberOfUsers, args.datasetPath),
    ),
  );

  let validationData: Dataset<DataFormat.Raw[D]> | undefined = undefined;
  if (args.validationDatasetPath) {
    validationData = (
      await getTaskData(
        task.id,
        0,
        1,
        args.validationDatasetPath,
        true,
        args.validationDatasetPath,
      )
    ).cached() as Dataset<DataFormat.Raw[D]>;
  }

  // Push the task to the server as it's not in the default ones
  let trainingTask = task;
  if (args.pushTask) {
    // Replace id with test ID, so that different partitions runs don't share the same id
    trainingTask = { ...task, id: args.testID };
    const model = await provider.modelCard.getModel();
    await pushTask(args.host, trainingTask as Task<D, Network>, model);
    model.dispose();
  }

  const logs = await Promise.all(
    dataSplits.map((data, i) =>
      runUser(
        trainingTask,
        args.host,
        data as Dataset<DataFormat.Raw[D]>,
        partitioned
          ? (loadCSVData(task.dataType, clientCSV(i, "val")) as Dataset<
              DataFormat.Raw[D]
            >)
          : validationData,
        i,
        numberOfUsers,
      ),
    ),
  );

  // Evaluate the global model of each round on the test set, from the round models
  if (args.testDatasetPath !== undefined) {
    // Tabular data is standardized with the statistics from all clients'
    // training data (standardization.json)
    const statsPath = path.join(args.datasetPath ?? "", "standardization.json");
    const metadata = existsSync(statsPath)
      ? (JSON.parse(await fs.readFile(statsPath, "utf8")) as ModelMetadata)
      : undefined;
    const raw = loadCSVData(task.dataType, args.testDatasetPath) as Dataset<
      DataFormat.Raw[D]
    >;
    const batches = [];
    for await (const batch of preprocess(task, raw, metadata).batch(
      task.trainingInformation.batchSize,
    ))
      batches.push(batch);
    const testSet = new Dataset(batches);

    const model = await provider.modelCard.getModel();
    const { epochs, roundDuration } = task.trainingInformation;
    const lines = [];
    for (const round of Range(0, epochs / roundDuration)) {
      const weights = await loadWeights(
        model,
        path.join(getOutputDir(), "round_models", `global_${round}.bin`),
      );
      model.weights = weights;
      weights.dispose();
      const { loss, accuracy } = await model.evaluate(testSet);
      lines.push(JSON.stringify({ round, loss, accuracy }) + "\n");
    }
    await fs.writeFile(
      path.join(getOutputDir(), "test_log.jsonl"),
      lines.join(""),
    );
    model.dispose();
  }

  if (args.saveLogs) {
    const dir = path.join(getOutputDir(), `${task.id}`);
    await fs.mkdir(dir, { recursive: true });

    const filePath = path.join(dir, `${task.id}_${numberOfUsers}users.json`);
    await fs.writeFile(filePath, JSON.stringify(logs, null, 2));
  }
}

main(args.provider, args.numberOfUsers).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
