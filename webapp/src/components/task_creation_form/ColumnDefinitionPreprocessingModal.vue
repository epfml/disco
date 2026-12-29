<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      @click.self="cancel"
    >
      <div
        class="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl bg-white dark:bg-slate-950"
        role="dialog"
        aria-modal="true"
        aria-labelledby="feature-definition-title"
      >
        <h4
          id="feature-definition-title"
          class="p-4 text-xl text-disco-blue md:p-6 dark:text-white"
        >
          Column Definition and Preprocessing
        </h4>

        <div
          class="flex min-h-0 flex-1 flex-col overflow-y-auto border-t border-gray-200 p-8 text-sm text-slate-500 dark:text-slate-200"
        >
          <FormLabel label="Name" type="required">
            <input
              :class="controlClass"
              :value="feature.name"
              type="text"
              placeholder="feature name"
              :readonly="readonly"
              @input="patch({ name: inputValue($event) })"
            />
          </FormLabel>

          <FormLabel label="Type">
            <select
              aria-label="Type"
              :class="controlClass"
              :value="feature.type"
              :disabled="readonly"
              @change="onTypeChange"
            >
              <option value="numerical">Numerical</option>
              <option value="categorical">Categorical</option>
            </select>

            <div
              v-if="feature.type === 'categorical'"
              class="flex flex-col gap-2 border-l border-gray-200 pl-3 dark:border-slate-600"
            >
              <span class="font-bold text-slate-600 dark:text-slate-200">
                Categories
                <span class="text-slate-400 dark:text-slate-400">*</span>
              </span>
              <div
                v-for="(category, index) in feature.categories"
                :key="index"
                class="flex flex-row items-center gap-2"
              >
                <input
                  aria-label="Category"
                  :class="[controlClass, 'min-w-0 flex-1']"
                  :value="category"
                  type="text"
                  placeholder="category"
                  :readonly="readonly"
                  @input="updateCategory(index, inputValue($event))"
                />
                <button
                  v-if="!readonly && index > 1"
                  type="button"
                  class="hover:text-red-500 transition duration-200"
                  aria-label="Delete category"
                  @click="removeCategory(index)"
                >
                  <BinIcon custom-class="h-4 w-4" />
                </button>
              </div>
              <CustomButton v-if="!readonly" @click="addCategory">
                add category
              </CustomButton>
            </div>
          </FormLabel>

          <FormLabel label="Handle Not Available (NA) values">
            <select
              :class="controlClass"
              :value="feature.missingValueHandling"
              :disabled="readonly"
              @change="onMissingChange"
            >
              <option value="raise">Not allowed (data connection fails if some data is missing)</option>
              <option value="delete-row">Delete row (drop the entire datapoint if any feature is missing)</option>
              <option value="impute">Fill missing data</option>
            </select>

            <div
              v-if="feature.missingValueHandling === 'impute'"
              class="flex flex-col gap-2 border-l border-gray-200 pl-3 dark:border-slate-600"
            >
              <div class="flex flex-col gap-1">
                <span class="font-bold text-slate-600 dark:text-slate-200">
                  Imputation
                </span>
                <select
                  aria-label="Imputation method (how to fill missing data)"
                  :class="controlClass"
                  :value="feature.imputation"
                  :disabled="readonly"
                  @change="onImputationChange"
                >
                  <template v-if="feature.type === 'numerical'">
                    <option value="mean">Average value</option>
                    <option value="constant">Constant value</option>
                  </template>
                  <template v-else>
                    <option value="mode">Mode (most frequent category)</option>
                    <option value="constant">Constant value</option>
                  </template>
                </select>
              </div>

              <div
                v-if="feature.imputation === 'constant'"
                class="flex flex-col gap-1"
              >
                <span class="font-bold text-slate-600 dark:text-slate-200">
                  Constant
                </span>
                <input
                  aria-label="Constant"
                  :class="controlClass"
                  :value="feature.constantValue"
                  type="text"
                  :readonly="readonly"
                  @input="patch({ constantValue: inputValue($event) })"
                />
              </div>
            </div>
          </FormLabel>

          <FormLabel v-if="feature.type === 'numerical'" label="Feature Scaling">
            <select
              :class="controlClass"
              :value="feature.scaling"
              :disabled="readonly"
              @change="onScalingChange"
            >
              <option value="standardization">Standardization</option>
              <option value="none">None</option>
              <option value="min-max">Min-Max</option>
              <option value="max-absolute">Max Absolute</option>
            </select>
          </FormLabel>

          <FormLabel v-if="feature.type === 'categorical'" label="Category Encoding">
            <select
              :class="controlClass"
              :value="feature.encoding"
              :disabled="readonly"
              @change="onEncodingChange"
            >
              <option value="one-hot">One-Hot</option>
              <option value="hash">Hash Encoding (or Feature Hashing)</option>
            </select>

            <div
              v-if="feature.encoding === 'hash'"
              class="flex flex-col gap-1 border-l border-gray-200 pl-3 dark:border-slate-600"
            >
              <span class="font-bold text-slate-600 dark:text-slate-200">
                Bin count
              </span>
              <input
                aria-label="Bin count"
                :class="controlClass"
                :value="feature.binCount"
                type="text"
                :readonly="readonly"
                @input="patch({ binCount: inputValue($event) })"
              />
            </div>
          </FormLabel>
        </div>

        <div
          v-if="showActions"
          class="flex shrink-0 justify-end gap-2 border-t border-gray-200 p-4"
        >
          <button type="button" :class="dismissClass" @click="cancel">
            Cancel
          </button>
          <button
            v-if="readonly"
            type="button"
            :class="dismissClass"
            @click="emit('remove')"
          >
            <BinIcon custom-class="h-4 w-4" />
            Delete Column
          </button>
          <CustomButton
            v-else
            class="!box-border !h-9 !min-w-0 !px-4 !py-0 !text-sm !leading-9 !normal-case"
            @click="save"
          >
            Save
          </CustomButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script lang="ts" setup>
import { List } from "immutable";
import { computed, onMounted, onUnmounted, ref } from "vue";

import type { ColumnInfo } from "@epfml/discojs";

import BinIcon from "@/assets/svg/BinIcon.vue";
import CustomButton from "@/components/simple/CustomButton.vue";

import FormLabel from "./FormLabel.vue";

type FeatureType = "numerical" | "categorical";
type MissingValueHandling = "raise" | "delete-row" | "impute";
type ImputationStrategy = "mean" | "mode" | "constant";
type Scaling = "standardization" | "none" | "min-max" | "max-absolute";
type Encoding = "one-hot" | "hash";

/** In-progress modal state. The committed value is a task column. */
type ColumnDraft = {
  name: string;
  type: FeatureType;
  missingValueHandling: MissingValueHandling;
  imputation: ImputationStrategy;
  constantValue: string;
  scaling: Scaling;
  encoding: Encoding;
  binCount: string;
  categories: List<string>;
};

const controlClass =
  "p-2 bg-gray-100 dark:bg-slate-700 border rounded-md border-gray-200 dark:border-slate-400 text-gray-700 dark:text-gray-200 focus:outline-hidden focus:border-disco-cyan";

const dismissClass =
  "inline-flex items-center gap-2 rounded-full border border-gray-300 px-4 py-2 text-sm text-slate-600 transition duration-200 hover:border-disco-cyan hover:text-disco-cyan dark:border-slate-500 dark:text-slate-200";

const props = withDefaults(
  defineProps<{
    initial: ColumnInfo;
    /** Review a column before deleting it. Inputs stay read-only. */
    readonly?: boolean;
  }>(),
  {
    readonly: false,
  },
);

const opened = draftFrom(props.initial);
const feature = ref(opened);
const openedSignature = draftSignature(opened);

const emit = defineEmits<{
  commit: [column: ColumnInfo];
  cancel: [];
  remove: [];
}>();

const dirty = computed(() => draftSignature(feature.value) !== openedSignature);
const showActions = computed(() => props.readonly || dirty.value);

function save(): void {
  const column = columnFrom(feature.value);
  if (column === undefined) return;
  emit("commit", column);
}

function cancel(): void {
  emit("cancel");
}

function patch(partial: Partial<ColumnDraft>): void {
  feature.value = { ...feature.value, ...partial };
}

function isMissingValueHandling(value: string): value is MissingValueHandling {
  return value === "raise" || value === "delete-row" || value === "impute";
}

function isImputationStrategy(value: string): value is ImputationStrategy {
  return value === "mean" || value === "mode" || value === "constant";
}

function isScaling(value: string): value is Scaling {
  return (
    value === "standardization" ||
    value === "none" ||
    value === "min-max" ||
    value === "max-absolute"
  );
}

function isEncoding(value: string): value is Encoding {
  return value === "one-hot" || value === "hash";
}

function onTypeChange(event: Event): void {
  const type = selectValue(event);
  if (type !== "numerical" && type !== "categorical") return;
  feature.value = normalizeDraft({ ...feature.value, type });
}

function onMissingChange(event: Event): void {
  const missingValueHandling = selectValue(event);
  if (!isMissingValueHandling(missingValueHandling)) return;
  patch({ missingValueHandling });
}

function onImputationChange(event: Event): void {
  const imputation = selectValue(event);
  if (!isImputationStrategy(imputation)) return;
  patch({ imputation });
}

function onScalingChange(event: Event): void {
  const scaling = selectValue(event);
  if (!isScaling(scaling)) return;
  patch({ scaling });
}

function onEncodingChange(event: Event): void {
  const encoding = selectValue(event);
  if (!isEncoding(encoding)) return;
  patch({ encoding });
}

function updateCategory(index: number, value: string): void {
  feature.value = {
    ...feature.value,
    categories: feature.value.categories.set(index, value),
  };
}

function removeCategory(index: number): void {
  if (index < 2) return;
  feature.value = {
    ...feature.value,
    categories: feature.value.categories.delete(index),
  };
}

function addCategory(): void {
  feature.value = {
    ...feature.value,
    categories: feature.value.categories.push(""),
  };
}

function inputValue(event: Event): string {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return "";
  return target.value;
}

function selectValue(event: Event): string {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return "";
  return target.value;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") cancel();
}

function draftSignature(draft: ColumnDraft): string {
  return JSON.stringify({
    name: draft.name,
    type: draft.type,
    missingValueHandling: draft.missingValueHandling,
    imputation: draft.imputation,
    constantValue: draft.constantValue,
    scaling: draft.scaling,
    encoding: draft.encoding,
    binCount: draft.binCount,
    categories: draft.categories.toArray(),
  });
}

function draftFrom(column: ColumnInfo): ColumnDraft {
  const { missing } = column.preprocessConfig;
  if (column.categories.length > 0) {
    const encoding = column.preprocessConfig.encoding;
    return normalizeDraft({
      name: column.name,
      type: "categorical",
      missingValueHandling: missing.handling,
      imputation: missing.handling === "impute" ? missing.strategy : "mode",
      constantValue:
        missing.handling === "impute" &&
        missing.strategy === "constant" &&
        typeof missing.value === "string"
          ? missing.value
          : "",
      scaling: "standardization",
      encoding: encoding?.method ?? "one-hot",
      binCount: encoding?.method === "hash" ? String(encoding.binCount) : "",
      categories: List(column.categories),
    });
  }

  return normalizeDraft({
    name: column.name,
    type: "numerical",
    missingValueHandling: missing.handling,
    imputation: missing.handling === "impute" ? missing.strategy : "mean",
    constantValue:
      missing.handling === "impute" &&
      missing.strategy === "constant" &&
      typeof missing.value === "number"
        ? String(missing.value)
        : "",
    scaling: column.preprocessConfig.scaling ?? "standardization",
    encoding: "one-hot",
    binCount: "",
    categories: List<string>(),
  });
}

function normalizeDraft(draft: ColumnDraft): ColumnDraft {
  const { missingValueHandling } = draft;

  if (draft.type === "numerical") {
    const imputation =
      draft.imputation === "mean" || draft.imputation === "constant"
        ? draft.imputation
        : "mean";
    return {
      ...draft,
      missingValueHandling,
      imputation,
      constantValue: imputation === "constant" ? draft.constantValue : "",
      encoding: "one-hot",
      binCount: "",
    };
  }

  const imputation = draft.imputation === "constant" ? "constant" : "mode";
  let categories = draft.categories;
  while (categories.size < 2) categories = categories.push("");
  return {
    ...draft,
    missingValueHandling,
    imputation,
    constantValue: imputation === "constant" ? draft.constantValue : "",
    scaling: "standardization",
    categories,
  };
}

function columnFrom(draft: ColumnDraft): ColumnInfo | undefined {
  const name = draft.name.trim();
  const categories = draft.categories
    .map((category) => category.trim())
    .filter((category) => category !== "")
    .toArray();
  if (name === "") return undefined;

  if (draft.type === "categorical") {
    if (categories.length < 2) return undefined;
    const binCount = Number(draft.binCount);
    const encoding =
      draft.encoding === "hash" && Number.isInteger(binCount) && binCount > 0
        ? { method: "hash" as const, binCount }
        : { method: "one-hot" as const };
    return {
      name,
      categories,
      preprocessConfig: {
        missing: categoricalMissing(draft),
        encoding,
      },
    };
  }

  return {
    name,
    categories: [],
    preprocessConfig: {
      missing: numericalMissing(draft),
      scaling: draft.scaling,
    },
  };
}

function numericalMissing(
  draft: ColumnDraft,
): ColumnInfo["preprocessConfig"]["missing"] {
  switch (draft.missingValueHandling) {
    case "raise":
    case "delete-row":
      return { handling: draft.missingValueHandling };
    case "impute": {
      if (draft.imputation === "constant") {
        const value = Number(draft.constantValue);
        if (!Number.isFinite(value)) return { handling: "raise" };
        return { handling: "impute", strategy: "constant", value };
      }
      return { handling: "impute", strategy: "mean" };
    }
  }
}

function categoricalMissing(
  draft: ColumnDraft,
): ColumnInfo["preprocessConfig"]["missing"] {
  if (
    draft.missingValueHandling === "raise" ||
    draft.missingValueHandling === "delete-row"
  )
    return { handling: draft.missingValueHandling };
  if (draft.imputation === "constant") {
    const value = draft.constantValue.trim();
    if (value === "") return { handling: "raise" };
    return { handling: "impute", strategy: "constant", value };
  }
  return { handling: "impute", strategy: "mode" };
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown);
});

onUnmounted(() => {
  window.removeEventListener("keydown", onKeydown);
});
</script>
