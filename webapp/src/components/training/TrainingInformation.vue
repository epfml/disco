<template>
  <div class="space-y-4 md:space-y-8">
    <!-- Fancy training statistics -->
    <div class="flex flex-wrap justify-center cards-gap">
      <!-- Hide the communication rounds when training alone -->
      <IconCardSmall
        v-if="!isTrainingAlone"
        v-tippy="{
          content:
            'The number of times the model has been updated with models shared by collaborators. No data is shared.',
          placement: 'top',
        }"
        header="Collaborative model sharing"
        :text="`${rounds.size}`"
        class="w-72 shrink-0 hover:cursor-pointer"
      >
        <ModelExchangeIcon custom-class="text-gray-300 w-9 h-9" />
      </IconCardSmall>
      <IconCardSmall
        v-tippy="{
          content:
            'The number of complete passes through the training dataset.',
          placement: 'top',
        }"
        header="epochs"
        :text="`${allEpochs.size} / ${numberOfEpochs}`"
        class="w-72 shrink-0 hover:cursor-pointer"
      >
        <TimerIcon />
      </IconCardSmall>
      <IconCardSmall
        v-tippy="{
          content:
            'The number of times the model has been updated during the current epoch.',
          placement: 'top',
        }"
        header="current batch"
        :text="`${batchesCount}`"
        class="w-72 shrink-0 hover:cursor-pointer"
      >
        <ModelUpdateIcon />
      </IconCardSmall>

      <!-- Hide the participants when training alone -->
      <IconCardSmall
        v-if="!isTrainingAlone"
        v-tippy="{
          content:
            'Number of collaborators concurrently training a model and sharing model updates.',
          placement: 'top',
        }"
        header="number of participants"
        :text="`${nbParticipants}`"
        class="w-72 shrink-0 hover:cursor-pointer"
      >
        <PeopleIcon />
      </IconCardSmall>
    </div>

    <!-- Training and validation loss charts -->
    <DropdownCard :initially-open @click="toggleAdvancedInfo">
      <template #title> Advanced information </template>
      <div class="grid grid-cols-1 md:grid-cols-2 cards-gap">
        <!-- Training loss users chart -->
        <IconCard>
          <template #title> Training Loss of the Model </template>

          <span class="text-2xl">
            {{ (lastEpoch?.training.loss ?? 0).toFixed(2) }}
          </span>
          <span class="text-sm"> training loss </span>

          <Line
            :options="lossChartsOptions"
            :data="{
              labels: chartsLabels,
              datasets: [{ label: 'Training loss', data: lossSeries.training }],
            }"
          />
        </IconCard>

        <!-- Training metric charts -->
        <IconCard v-for="metric in displayedMetrics" :key="metric">
          <template #title>
            Training {{ metricDisplayInfo(metric).label }} of the Model
          </template>

          <span class="text-2xl">
            {{
              formatMetricValue(metric, lastEpoch?.training.metrics.get(metric))
            }}
          </span>
          <span class="text-sm">
            {{ metricUnitCaption(metric, "training") }}
          </span>

          <Line
            :options="metricChartOptions(metric)"
            :data="{
              labels: chartsLabels,
              datasets: [
                {
                  label: `Training ${metricDisplayInfo(metric).shortLabel}`,
                  data: metricSeries[metric]?.training ?? [],
                },
              ],
            }"
          />
        </IconCard>
      </div>

      <!-- Validation loss and metric charts -->
      <div
        v-if="hasValidationData"
        class="grid grid-cols-1 md:grid-cols-2 cards-gap"
      >
        <!-- Validation Loss users chart -->
        <IconCard>
          <template #title> Validation Loss of the Model </template>

          <span class="text-2xl">
            {{ (lastEpoch?.validation?.loss ?? 0).toFixed(2) }}
          </span>
          <span class="text-sm"> validation loss </span>

          <Line
            :options="lossChartsOptions"
            :data="{
              labels: chartsLabels,
              datasets: [
                { label: 'Validation loss', data: lossSeries.validation },
              ],
            }"
          />
        </IconCard>
        <!-- Validation metric charts -->
        <IconCard v-for="metric in displayedMetrics" :key="metric">
          <template #title>
            Validation {{ metricDisplayInfo(metric).label }} of the Model
          </template>

          <span class="text-2xl">
            {{
              formatMetricValue(
                metric,
                lastEpoch?.validation?.metrics.get(metric),
              )
            }}
          </span>
          <span class="text-sm">
            {{ metricUnitCaption(metric, "validation") }}
          </span>

          <Line
            :options="metricChartOptions(metric)"
            :data="{
              labels: chartsLabels,
              datasets: [
                {
                  label: `Validation ${metricDisplayInfo(metric).shortLabel}`,
                  data: metricSeries[metric]?.validation ?? [],
                },
              ],
            }"
          />
        </IconCard>
      </div>
    </DropdownCard>
  </div>
</template>

<script setup lang="ts">
import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
  type ChartOptions,
  type TooltipPositionerFunction,
} from "chart.js";
import type { List } from "immutable";
import { Range } from "immutable";
import { computed, ref } from "vue";
import { Line } from "vue-chartjs";

import type { BatchLogs, EpochLogs, RoundLogs } from "@epfml/discojs";

import IconCardSmall from "@/components/containers/IconCardSmall.vue";
import IconCard from "@/components/containers/IconCard.vue";
import TimerIcon from "@/assets/svg/TimerIcon.vue";
import ModelExchangeIcon from "@/assets/svg/ModelExchangeIcon.vue";
import ModelUpdateIcon from "@/assets/svg/ModelUpdateIcon.vue";
import PeopleIcon from "@/assets/svg/PeopleIcon.vue";
import DropdownCard from "../containers/DropdownCard.vue";
import { useThemeStore } from "@/store";
import {
  formatMetricValue,
  metricDisplayInfo,
  metricToDisplayValue,
  metricUnitCaption,
} from "./metrics";

ChartJS.register(
  CategoryScale,
  Filler,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
);

const theme = useThemeStore();

const initiallyOpen = ref(
  localStorage.getItem("initiallyOpen") === "true" ? true : false,
);

const props = defineProps<{
  rounds: List<RoundLogs>;
  epochsOfRound: List<EpochLogs>;
  numberOfEpochs: number;
  batchesOfEpoch: List<BatchLogs>;
  hasValidationData: boolean; // TODO infer from logs
  metrics?: string[];
  isTrainingAlone: boolean; // Should be set to True if using the training scheme 'local'
  isTraining: boolean; // Is the user currently training a model
  nbParticipants: number; // Number of participants in the training
}>();

const batchesCount = computed(() => props.batchesOfEpoch.size);

const allEpochs = computed<List<EpochLogs>>((oldValue) => {
  const ret = props.rounds
    .flatMap((round) => round.epochs)
    .concat(props.epochsOfRound);

  // avoid recomputing dependencies such as when finishing round
  if (oldValue !== undefined && ret.equals(oldValue)) return oldValue;

  return ret;
});
const lastEpoch = computed(() => allEpochs.value.last());

const displayedMetrics = computed<string[]>(() => {
  if (props.metrics !== undefined) return props.metrics;
  return lastEpoch.value?.training.metrics.keySeq().toArray() ?? ["accuracy"];
});

const metricSeries = computed<
  Record<string, { training: number[]; validation: number[] }>
>(() => {
  const result: Record<string, { training: number[]; validation: number[] }> =
    {};
  for (const name of displayedMetrics.value) {
    result[name] = {
      training: allEpochs.value
        .map((epoch) =>
          metricToDisplayValue(name, epoch.training.metrics.get(name) ?? 0),
        )
        .toArray(),
      validation: allEpochs.value
        .map((epoch) =>
          metricToDisplayValue(name, epoch.validation?.metrics.get(name) ?? 0),
        )
        .toArray(),
    };
  }
  return result;
});
const lossSeries = computed(() =>
  allEpochs.value
    .map((epoch) => ({
      training: epoch.training.loss,
      validation: epoch.validation?.loss ?? 0,
    }))
    .reduce(
      ({ training, validation }, cur) => ({
        training: training.concat([cur.training]),
        validation: validation.concat([cur.validation]),
      }),
      {
        training: [] as number[],
        validation: [] as number[],
      },
    ),
);

const chartsLabels = computed<string[]>(() =>
  Range(1, allEpochs.value.size + 1)
    .map((e) => `${e}`)
    .toArray(),
);
const textColor = theme.selectByTheme("rgb(100, 116, 139)", "rgb(226 232 240)");

Tooltip.positioners.left = function (items, event) {
  const nearest = Tooltip.positioners.nearest.bind(this)(items, event);
  if (nearest === false) return false;

  return {
    x: this.chart.chartArea.left,
    y: nearest.y,
  };
};
declare module "chart.js" {
  interface TooltipPositionerMap {
    left: TooltipPositionerFunction<"line">;
  }
}

const commonChartsOptions = computed<ChartOptions<"line">>(() => ({
  plugins: {
    legend: { display: false },
    tooltip: {
      enabled: true,
      displayColors: false,
      position: "left",
    },
  },
  elements: {
    line: {
      fill: "start",
      tension: 0.4,
      borderColor: theme.selectByTheme("#6096BA", "#cbd5e1").value,
      backgroundColor: theme.selectByTheme("#E2E8F0", "#1A3A4F").value,
    },
    point: {
      pointStyle: false,
    },
  },
  interaction: {
    intersect: false,
    mode: "index",
  },
}));

function buildScaledOptions(
  values: number[],
  options?: { yMax?: number; allowNegative?: boolean },
): ChartOptions<"line"> {
  const finite = values.filter(Number.isFinite);
  if (options?.yMax !== undefined) {
    return {
      ...commonChartsOptions.value,
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: textColor.value },
        },
        y: {
          max: options.yMax,
          min: 0,
          grid: { display: false },
          ticks: { color: textColor.value },
        },
      },
    };
  }

  if (options?.allowNegative && finite.some((v) => v < 0)) {
    return {
      ...commonChartsOptions.value,
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: textColor.value },
        },
        y: {
          grid: { display: false },
          ticks: { color: textColor.value },
        },
      },
    };
  }

  const maxVal = finite.reduce((max, v) => Math.max(max, v), 0);
  // if no positive values were logged yet, set the max to 10 arbitrarily
  const yAxisMax = maxVal > 0 ? maxVal : 10;

  return {
    ...commonChartsOptions.value,
    scales: {
      x: {
        grid: { display: false },
        ticks: { color: textColor.value },
      },
      y: {
        max: yAxisMax,
        min: 0,
        grid: { display: false },
        ticks: { color: textColor.value },
      },
    },
  };
}

function metricChartOptions(name: string): ChartOptions<"line"> {
  const info = metricDisplayInfo(name);
  const series = metricSeries.value[name];
  return buildScaledOptions(
    [...(series?.training ?? []), ...(series?.validation ?? [])],
    { yMax: info.yMax, allowNegative: info.allowNegative },
  );
}

const lossChartsOptions = computed<ChartOptions<"line">>(() =>
  buildScaledOptions([
    ...lossSeries.value.training,
    ...lossSeries.value.validation,
  ]),
);

// Function to toggle the advanced information
function toggleAdvancedInfo(): void {
  const newOpen = initiallyOpen.value === false ? true : false;
  localStorage.setItem("initiallyOpen", newOpen + "");
  initiallyOpen.value = newOpen;
}
</script>
