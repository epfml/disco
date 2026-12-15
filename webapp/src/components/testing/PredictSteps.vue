<template>
  <!-- Language model prompting is currently unavailable   -->
  <div v-if="task.dataType === 'text'" v-show="validationStore.step !== 0">
    <div class="flex justify-center items-center mb-4">
      <span
        class="shrink-0 py-4 px-4 bg-purple-100 dark:text-disco-dark-blue rounded-md flex flex-row gap-x-4 items-center"
      >
        <InfoIcon custom-class="min-w-6 min-h-6 w-6 h-6" />

        Prompting a language model will be available soon!
      </span>
    </div>
  </div>

  <div
    v-show="validationStore.step === 1"
    class="flex flex-col space-y-4 md:space-y-8"
  >
    <UnlabeledDatasetInput v-model="dataset" :task>
      <template #header> <DataDescription :task /> </template>
    </UnlabeledDatasetInput>
  </div>

  <div v-show="validationStore.step === 2">
    <div class="space-y-8 mb-8 w-full lg:max-w-card mx-auto">
      <IconCard>
        <template #title> Run model inference </template>

        <div v-show="generator === undefined">
          By clicking the button below, you will be able to predict using the
          selected model with chosen dataset of yours.

          <div class="flex justify-center mt-4">
            <CustomButton @click="startInference()"> predict </CustomButton>
          </div>
        </div>
        <div v-show="generator !== undefined">
          <div class="flex justify-center">
            <CustomButton @click="stopInference()">
              stop inference
            </CustomButton>
          </div>
        </div>
      </IconCard>

      <IconCard>
        <!-- header -->
        <template #title>Inference metrics</template>
        <!-- stats -->
        <div class="flex justify-center p-4">
          <div class="text-center">
            <span class="text-2xl"> {{ visitedSamples }} </span>
            <span class="text-sm">&nbsp;samples visited</span>
          </div>
        </div>
      </IconCard>
    </div>

    <div v-if="predictions !== undefined">
      <div class="mx-auto text-center pb-8">
        <CustomButton @click="saveCsv()"> download as csv </CustomButton>
      </div>

      <!-- Image gallery -->
      <div v-if="task.dataType === 'image'" class="grid grid-cols-6 gap-6">
        <ImageCard
          v-for="(result, index) in predictions as Results['image']"
          :key="index"
          :image="result.input.image"
        >
          <template #title>
            <span class="font-bold uppercase">
              {{ result.output }}
            </span>
          </template>
        </ImageCard>
      </div>

      <div
        v-else-if="task.dataType === 'tabular'"
        class="mx-auto p-4 w-full h-full max-h-128 bg-white dark:bg-slate-950 rounded-md overflow-x-scroll overflow-y-hidden"
      >
        <TableLayout
          :columns="
            (predictions as Results['tabular']).labels.input.concat(
              (predictions as Results['tabular']).labels.output,
            )
          "
          :rows="
            (predictions as Results['tabular']).results.map(
              ({ input, output }) => input.push(output),
            )
          "
        />
      </div>
    </div>
  </div>
</template>
<script lang="ts" setup generic="D extends DataType">
import * as d3 from "d3";
import createDebug from "debug";
import { List } from "immutable";
import { computed, onUnmounted, ref, toRaw } from "vue";

import type {
  DataFormat,
  DataType,
  Model,
  Network,
  Task,
} from "@epfml/discojs";
import { Validator } from "@epfml/discojs";

import InfoIcon from "@/assets/svg/InfoIcon.vue";
import { useToaster } from "@/composables/toaster";
import { useValidationStore } from "@/store";

import DataDescription from "@/components/dataset_input/DataDescription.vue";
import IconCard from "@/components/containers/IconCard.vue";
import ImageCard from "@/components/containers/ImageCard.vue";
import TableLayout from "@/components/containers/TableLayout.vue";
import CustomButton from "@/components/simple/CustomButton.vue";
import UnlabeledDatasetInput from "@/components/dataset_input/UnlabeledDatasetInput.vue";
import type { UnlabeledDataset } from "@/components/dataset_input/types.js";

const debug = createDebug("webapp:testing:PredictSteps");
const toaster = useToaster();
const validationStore = useValidationStore();

const props = defineProps<{
  task: Task<D, Network>;
  model: Model<D>;
}>();

interface Results {
  image: List<{
    input: { filename: string; image: ImageData };
    output: string;
  }>;
  tabular: {
    labels: { input: List<string>; output: string };
    results: List<{ input: List<string>; output: string }>;
  };
  text: never;
}

const dataset = ref<UnlabeledDataset[D]>();
const generator = ref<AsyncGenerator<DataFormat.Inferred[D], void>>();
const predictions = ref<Results[D]>();

const visitedSamples = computed<number>(() => {
  if (predictions.value === undefined) return 0;

  switch (props.task.dataType) {
    case "image":
      return (predictions.value as Results["image"]).size;
    case "tabular":
      return (predictions.value as Results["tabular"]).results.size;
    case "text":
      throw new Error("disabled dataset type");
    default: {
      const _: never = props.task;
      throw new Error("should never happen");
    }
  }
});

async function startInference(): Promise<void> {
  if (dataset.value === undefined) {
    toaster.error("Upload a dataset first");
    return;
  }

  toaster.info("Model inference started");
  try {
    switch (props.task.dataType) {
      case "image":
        await startImageInference(
          props.task as Task<"image", Network>,
          toRaw(props.model) as Model<"image">,
          toRaw(dataset.value) as UnlabeledDataset["image"],
        );
        break;
      case "tabular":
        await startTabularInference(
          props.task as Task<"tabular", Network>,
          toRaw(props.model) as Model<"tabular">,
          toRaw(dataset.value) as UnlabeledDataset["tabular"],
        );
        break;
      case "text":
        throw new Error("disabled dataset type");
    }

    toaster.success("Model inference finished successfully!");
  } catch (e) {
    debug("while infering: %o", e);
    toaster.error("Something went wrong during model inference");
  }
}

async function startImageInference(
  task: Task<"image", Network>,
  model: Model<"image">,
  dataset: UnlabeledDataset["image"],
): Promise<void> {
  const validator = new Validator(task, model);

  let results: Results["image"] = List();
  try {
    const gen = validator.infer(dataset.map(({ image }) => image));
    generator.value = gen as AsyncGenerator<DataFormat.Inferred[D], void>;
    for await (const [{ filename, image }, output] of dataset.zip(toRaw(gen))) {
      results = results.push({
        input: {
          filename,
          image: new ImageData(
            new Uint8ClampedArray(image.data),
            image.width,
            image.height,
          ),
        },
        output,
      });

      predictions.value = results as Results[D];
    }
  } finally {
    generator.value = undefined;
  }
}

async function startTabularInference(
  task: Task<"tabular", Network>,
  model: Model<"tabular">,
  dataset: UnlabeledDataset["tabular"],
): Promise<void> {
  const labels = {
    input: List(
      task.trainingInformation.columnsInfo
        .filter(
          (columnInfo) =>
            columnInfo.name !== task.trainingInformation.outputColumnName,
        )
        .map((columnInfo) => columnInfo.name),
    ),
    output: `Predicted_${task.trainingInformation.outputColumnName}`,
  };
  const validator = new Validator(task, model);

  let results: Results["tabular"]["results"] = List();
  try {
    const gen = validator.infer(dataset);
    generator.value = gen as AsyncGenerator<DataFormat.Inferred[D], void>;
    for await (const [input, prediction] of dataset.zip(toRaw(gen))) {
      results = results.push({
        input: labels.input.map((label) => {
          const ret = input[label];
          if (ret === undefined)
            throw new Error("row doesn't have expected label");
          return ret;
        }),
        output: prediction.toString(),
      });

      predictions.value = { labels, results } as Results[D];
    }
  } finally {
    generator.value = undefined;
  }
}

// the model may be disposed once we're gone, don't keep inferring with it
onUnmounted(() => void stopInference());

async function stopInference(): Promise<void> {
  const g = generator.value;
  if (g === undefined) return;

  generator.value = undefined;
  await g.return();
}

function saveCsv() {
  if (predictions.value === undefined)
    throw new Error("asked to save CSV without predictions results");

  const csvData = format(predictions.value);
  const blob = new Blob([csvData], { type: "text/csv;charset=utf-8;" });
  const downloadLink = document.createElement("a");
  downloadLink.setAttribute("href", URL.createObjectURL(blob));
  downloadLink.setAttribute(
    "download",
    `predictions_${props.task.id}_${Date.now()}.csv`,
  );
  downloadLink.click();

  function format(predictions: Results[D]): string {
    switch (props.task.dataType) {
      case "image":
        return d3.csvFormatRows([
          ["Filename", "Prediction"],
          ...(predictions as Results["image"]).map(({ input, output }) => [
            input.filename,
            output,
          ]),
        ]);
      case "tabular": {
        const preds = predictions as Results["tabular"];
        return d3.csvFormatRows([
          preds.labels.input.concat(preds.labels.output).toArray(),
          ...preds.results.map(({ input, output }) =>
            input.push(output).toArray(),
          ),
        ]);
      }
      case "text":
        throw new Error("disabled dataset type");
    }
  }
}
</script>
