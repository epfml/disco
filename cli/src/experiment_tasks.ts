import * as tf from "@tensorflow/tfjs";

import type { Task, TaskProvider } from "@epfml/discojs";
import { TFJS } from "@epfml/discojs";

/**
 * Tasks for experiments: each dataset is trained with each model of its data
 * type, under the id `<dataset>_<model>` (e.g. `cifar10_lenet5`).
 */

interface Dataset {
  dataType: "image" | "tabular";
  inputShape: number[];
  // number of classes, 1 for binary classification
  outputs: number;
  // task fields specific to the data type
  trainingInformation: object;
}

type Init = () => ReturnType<typeof tf.initializers.glorotUniform>;
type HiddenLayers = (init: Init) => tf.layers.Layer[];

const categories = (n: number) =>
  Array.from({ length: n }, (_, i) => `${i + 1}`);

const DATASETS: Record<string, Dataset> = {
  cifar10: {
    dataType: "image",
    inputShape: [32, 32, 3],
    outputs: 10,
    trainingInformation: {
      IMAGE_H: 32,
      IMAGE_W: 32,
      LABEL_LIST: [
        "airplane",
        "automobile",
        "bird",
        "cat",
        "deer",
        "dog",
        "frog",
        "horse",
        "ship",
        "truck",
      ],
    },
  },
  cifar100: {
    dataType: "image",
    inputShape: [32, 32, 3],
    outputs: 100,
    trainingInformation: {
      IMAGE_H: 32,
      IMAGE_W: 32,
      // fine labels, in the order of the dataset's meta file
      LABEL_LIST: [
        "apple",
        "aquarium_fish",
        "baby",
        "bear",
        "beaver",
        "bed",
        "bee",
        "beetle",
        "bicycle",
        "bottle",
        "bowl",
        "boy",
        "bridge",
        "bus",
        "butterfly",
        "camel",
        "can",
        "castle",
        "caterpillar",
        "cattle",
        "chair",
        "chimpanzee",
        "clock",
        "cloud",
        "cockroach",
        "couch",
        "crab",
        "crocodile",
        "cup",
        "dinosaur",
        "dolphin",
        "elephant",
        "flatfish",
        "forest",
        "fox",
        "girl",
        "hamster",
        "house",
        "kangaroo",
        "keyboard",
        "lamp",
        "lawn_mower",
        "leopard",
        "lion",
        "lizard",
        "lobster",
        "man",
        "maple_tree",
        "motorcycle",
        "mountain",
        "mouse",
        "mushroom",
        "oak_tree",
        "orange",
        "orchid",
        "otter",
        "palm_tree",
        "pear",
        "pickup_truck",
        "pine_tree",
        "plain",
        "plate",
        "poppy",
        "porcupine",
        "possum",
        "rabbit",
        "raccoon",
        "ray",
        "road",
        "rocket",
        "rose",
        "sea",
        "seal",
        "shark",
        "shrew",
        "skunk",
        "skyscraper",
        "snail",
        "snake",
        "spider",
        "squirrel",
        "streetcar",
        "sunflower",
        "sweet_pepper",
        "table",
        "tank",
        "telephone",
        "television",
        "tiger",
        "tractor",
        "train",
        "trout",
        "tulip",
        "turtle",
        "wardrobe",
        "whale",
        "willow_tree",
        "wolf",
        "woman",
        "worm",
      ],
    },
  },
  covertype: {
    dataType: "tabular",
    // 10 numerical columns, 4 wilderness areas and 40 soil types one-hot encoded
    inputShape: [54],
    // lodgepole pine or not
    outputs: 1,
    trainingInformation: {
      inputColumns: [
        "Elevation",
        "Aspect",
        "Slope",
        "Horizontal_Distance_To_Hydrology",
        "Vertical_Distance_To_Hydrology",
        "Horizontal_Distance_To_Roadways",
        "Hillshade_9am",
        "Hillshade_Noon",
        "Hillshade_3pm",
        "Horizontal_Distance_To_Fire_Points",
        "Wilderness_Area",
        "Soil_Type",
      ],
      categoricalColumns: {
        Wilderness_Area: categories(4),
        Soil_Type: categories(40),
      },
      outputColumn: "Lodgepole_Pine",
    },
  },
};

// Hidden layers only: the output layer depends on the dataset
const MODELS: Record<Dataset["dataType"], Record<string, HiddenLayers>> = {
  image: {
    // LeNet-5 of NIID-Bench, 62k parameters on CIFAR-10
    lenet5: (init) => [
      tf.layers.conv2d({
        filters: 6,
        kernelSize: 5,
        activation: "relu",
        kernelInitializer: init(),
      }),
      tf.layers.maxPooling2d({ poolSize: 2 }),
      tf.layers.conv2d({
        filters: 16,
        kernelSize: 5,
        activation: "relu",
        kernelInitializer: init(),
      }),
      tf.layers.maxPooling2d({ poolSize: 2 }),
      tf.layers.flatten(),
      tf.layers.dense({
        units: 120,
        activation: "relu",
        kernelInitializer: init(),
      }),
      tf.layers.dense({
        units: 84,
        activation: "relu",
        kernelInitializer: init(),
      }),
    ],
    // CNN of FedDyn, the same on CIFAR-10 and CIFAR-100: two 5x5 convolutions of
    // 64 filters, then dense 384 and 192, 798k parameters on CIFAR-10, 815k on CIFAR-100
    cnn: (init) => [
      tf.layers.conv2d({
        filters: 64,
        kernelSize: 5,
        activation: "relu",
        kernelInitializer: init(),
      }),
      tf.layers.maxPooling2d({ poolSize: 2 }),
      tf.layers.conv2d({
        filters: 64,
        kernelSize: 5,
        activation: "relu",
        kernelInitializer: init(),
      }),
      tf.layers.maxPooling2d({ poolSize: 2 }),
      tf.layers.flatten(),
      tf.layers.dense({
        units: 384,
        activation: "relu",
        kernelInitializer: init(),
      }),
      tf.layers.dense({
        units: 192,
        activation: "relu",
        kernelInitializer: init(),
      }),
    ],
  },
  tabular: {
    // MLP 32-16-8 of NIID-Bench, 2.4k parameters on Covertype
    mlp: (init) =>
      [32, 16, 8].map((units) =>
        tf.layers.dense({
          units,
          activation: "relu",
          kernelInitializer: init(),
        }),
      ),
    // MLP 512-512-512, 554k parameters on Covertype
    mlp512: (init) =>
      [512, 512, 512].map((units) =>
        tf.layers.dense({
          units,
          activation: "relu",
          kernelInitializer: init(),
        }),
      ),
  },
};

function getModel(
  dataset: Dataset,
  hiddenLayers: HiddenLayers,
  seed: number,
  learningRate: number,
): TFJS<Dataset["dataType"]> {
  // one seed per layer, otherwise layers of the same shape start identical
  let layerSeed = seed * 100;
  const init: Init = () => tf.initializers.glorotUniform({ seed: layerSeed++ });

  const binary = dataset.outputs === 1;
  const model = tf.sequential({
    layers: [
      tf.layers.inputLayer({ inputShape: dataset.inputShape }),
      ...hiddenLayers(init),
      tf.layers.dense({
        units: dataset.outputs,
        activation: binary ? "sigmoid" : "softmax",
        kernelInitializer: init(),
      }),
    ],
  });
  model.compile({
    optimizer: tf.train.sgd(learningRate),
    loss: binary ? "binaryCrossentropy" : "categoricalCrossentropy",
    metrics: ["accuracy"],
  });

  return new TFJS(dataset.dataType, model);
}

/**
 * Generates the tasks for the experiment based on the provided seed, learning rate, and number of users.
 * @param seed The random seed to use for model initialization.
 * @param learningRate The learning rate for the optimizer.
 * @param numberOfUsers The number of users participating in the federated experiment.
 * @returns An array of task providers for the experiment.
 */
export function experimentTasks(
  seed: number,
  learningRate: number,
  numberOfUsers: number,
): TaskProvider<Dataset["dataType"], "federated">[] {
  return Object.entries(DATASETS).flatMap(([datasetName, dataset]) =>
    Object.entries(MODELS[dataset.dataType]).map(([modelName, layers]) => {
      const id = `${datasetName}_${modelName}`;

      return {
        getTask: () =>
          Promise.resolve({
            id,
            dataType: dataset.dataType,
            displayInformation: {
              title: id,
              summary: { preview: id, overview: id },
            },
            trainingInformation: {
              epochs: 100,
              roundDuration: 2,
              batchSize: 32,
              validationSplit: 0,
              minNbOfParticipants: numberOfUsers, // all clients start the first round together
              scheme: "federated",
              // FedAvg: clients with more training samples count more
              aggregation: {
                strategy: "mean",
                params: { weightBySamples: true },
              },
              tensorBackend: "tfjs",
              ...dataset.trainingInformation,
            },
          } as Task<Dataset["dataType"], "federated">),
        modelCard: {
          card: { id, name: id, dataType: dataset.dataType },
          getModel: () =>
            Promise.resolve(getModel(dataset, layers, seed, learningRate)),
        },
      };
    }),
  );
}
