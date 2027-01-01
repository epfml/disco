<template>
  <div class="space-y-4 md:space-y-8 mx-auto w-full max-w-card">
    <IconCard>
      <template #title>
        {{ props.task.displayInformation.title }}
      </template>

      <div>{{ props.task.displayInformation.summary.preview }}</div>
      <div>{{ props.task.displayInformation.summary.overview }}</div>
    </IconCard>

    <IconCard v-if="task.displayInformation.model !== undefined">
      <template #title> The Model </template>
      <template #icon> <ModelIcon /> </template>

      <div>{{ task.displayInformation.model }}</div>
    </IconCard>

    <DropdownCard>
      <template #title> Parameters </template>

      <table>
        <tbody>
          <tr>
            <th colspan="2" class="text-slate-600 dark:text-slate-200">
              Training
            </th>
          </tr>
          <tr>
            <th>Epochs</th>
            <td>{{ task.trainingInformation.epochs }}</td>
          </tr>
          <tr>
            <th>Validation split</th>
            <td>{{ task.trainingInformation.validationSplit }}</td>
          </tr>
          <tr>
            <th>Batch size</th>
            <td>{{ task.trainingInformation.batchSize }}</td>
          </tr>
          <tr
            v-if="
              task.trainingInformation.training?.strategy?.name === 'fedprox'
            "
          >
            <th>Local training strategy</th>
            <td>
              FedProx (μ =
              {{ task.trainingInformation.training.strategy.params.mu }})
            </td>
          </tr>
          <tr
            v-if="task.trainingInformation.training?.learningRate !== undefined"
          >
            <th>Learning rate</th>
            <td>{{ task.trainingInformation.training.learningRate }}</td>
          </tr>
          <tr v-if="task.trainingInformation.scheme !== 'local'">
            <th>Minimum # of ready peers before aggregation</th>
            <td>{{ task.trainingInformation.minNbOfParticipants }}</td>
          </tr>
          <tr v-if="task.dataType === 'image'">
            <th>Height of image (pixels)</th>
            <td>
              {{ task.trainingInformation.IMAGE_H }}
            </td>
          </tr>
          <tr v-if="task.dataType === 'image'">
            <th>Width of image (pixels)</th>
            <td>
              {{ task.trainingInformation.IMAGE_W }}
            </td>
          </tr>
          <tr v-if="task.dataType === 'image'">
            <th>List of labels</th>
            <td>
              {{ task.trainingInformation.LABEL_LIST.join(", ") }}
            </td>
          </tr>
        </tbody>
        <tbody v-if="task.trainingInformation.scheme !== 'local'">
          <tr>
            <th colspan="2" class="text-slate-600 dark:text-slate-200">
              Privacy
            </th>
          </tr>
          <tr>
            <th>Differential Privacy: Noise Scale</th>
            <td>
              {{
                task.trainingInformation.precommunication?.privacy?.epsilon ??
                "Unused"
              }}
            </td>
          </tr>
          <tr>
            <th>Differential Privacy: Delta</th>
            <td>
              {{
                task.trainingInformation.precommunication?.privacy?.delta ??
                "Unused"
              }}
            </td>
          </tr>
          <tr>
            <th>Differential Privacy: Default Clipping Radius</th>
            <td>
              {{
                task.trainingInformation.precommunication?.privacy
                  ?.clippingRadius ?? "Unused"
              }}
            </td>
          </tr>
          <tr v-if="task.trainingInformation.aggregation.strategy === 'mean'">
            <th>Contributions weighted by number of samples</th>
            <td>
              {{
                task.trainingInformation.aggregation.params.weightBySamples
                  ? "Yes"
                  : "No"
              }}
            </td>
          </tr>
          <template
            v-if="task.trainingInformation.aggregation.strategy === 'byzantine'"
          >
            <tr>
              <th>Byzantine Fault Tolerance: Clipping Radius</th>
              <td>
                {{ task.trainingInformation.aggregation.params.clippingRadius }}
              </td>
            </tr>
            <tr>
              <th>Byzantine Fault Tolerance: Max Iterations</th>
              <td>
                {{ task.trainingInformation.aggregation.params.maxIterations }}
              </td>
            </tr>
            <tr>
              <th>Byzantine Fault Tolerance: Momentum (Beta)</th>
              <td>
                {{ task.trainingInformation.aggregation.params.beta }}
              </td>
            </tr>
          </template>
          <tr v-if="task.trainingInformation.aggregation.strategy === 'secure'">
            <th>Maximum Value of Shares used in Secure Aggregation</th>
            <td>
              {{ task.trainingInformation.aggregation.params.maxShareValue }}
            </td>
          </tr>
        </tbody>
      </table>
    </DropdownCard>
  </div>
</template>

<script lang="ts" setup>
import type { DataType, Network, Task } from "@epfml/discojs";

import IconCard from "@/components/containers/IconCard.vue";
import DropdownCard from "@/components/containers/DropdownCard.vue";
import ModelIcon from "@/assets/svg/ModelIcon.vue";

const props = defineProps<{ task: Task<DataType, Network> }>();
</script>

<style lang="css" scoped>
th[colspan] {
  font-weight: bold;
}
th {
  font-weight: normal; /* webkit makes it bold */
  text-align: left;
}

tr:not(:first-child) > * {
  padding-left: 1rem;
}
</style>
