<template>
  <div
    ref="scroller"
    class="min-w-0"
    :class="rows.size > 4 ? 'overflow-y-auto' : ''"
    :style="
      scrollMaxHeight === undefined ? undefined : { maxHeight: scrollMaxHeight }
    "
  >
    <table class="text-left w-full table-fixed min-w-0">
      <thead
        class="sticky top-0 z-10 border-b-4 border-gray-200 bg-white px-2 dark:bg-slate-950"
      >
        <tr class="py-2">
          <th
            v-for="(column, index) in columns"
            :key="index"
            class="text-left font-bold pr-2"
            :class="
              column === 'Name'
                ? 'w-[32%]'
                : column === 'Preprocessing'
                  ? 'whitespace-nowrap'
                  : 'w-10 whitespace-nowrap'
            "
          >
            {{ column }}
          </th>
          <th class="w-11 text-left text-xs font-bold leading-5">Actions</th>
        </tr>
      </thead>

      <tbody class="w-full px-2">
        <tr v-for="(row, i) in rows" :key="i">
          <td
            v-for="(value, j) in row"
            :key="j"
            class="py-2 align-top pr-2"
            :class="[
              columns.get(j) === 'Preprocessing'
                ? 'max-w-0 overflow-hidden italic'
                : '',
              columns.get(j) === 'Name' ? 'max-w-0 overflow-hidden' : '',
              columns.get(j) !== 'Preprocessing' && columns.get(j) !== 'Name'
                ? 'break-words'
                : '',
              { 'border-b border-gray-200': i < rows.size - 1 },
            ]"
          >
            <template v-if="columns.get(j) === 'Preprocessing'">
              <div
                v-for="(part, k) in preprocessingParts(value)"
                :key="k"
                class="truncate"
                :title="part.label + part.value"
              >
                <span class="not-italic underline">{{ part.label }}</span
                >{{ part.value }}
              </div>
            </template>
            <template v-else-if="columns.get(j) === 'Name'">
              <div class="truncate" :title="nameTitle(value, i)">
                {{ value }}
                <span v-if="categoryText(i) !== ''"
                  >(<i class="fa-solid fa-tags" aria-hidden="true"></i>:
                  {{ categoryText(i) }})</span
                >
              </div>
            </template>
            <template v-else>{{ value }}</template>
          </td>
          <td
            class="py-2 align-top"
            :class="{ 'border-b border-gray-200': i < rows.size - 1 }"
          >
            <div class="flex flex-row items-center gap-2">
              <button
                type="button"
                class="hover:text-disco-cyan transition duration-200"
                aria-label="View feature"
                @click.stop="emit('edit', i)"
              >
                <i class="fa-solid fa-eye"></i>
              </button>
              <button
                v-if="canDelete"
                type="button"
                class="hover:text-red-500 transition duration-200"
                aria-label="Delete feature"
                @click.stop="emit('delete', i)"
              >
                <BinIcon custom-class="h-4 w-4" />
              </button>
            </div>
          </td>
        </tr>
        <tr v-if="rows.isEmpty() && emptyMessage !== undefined">
          <td :colspan="columns.size + 1" class="py-4 text-center">
            {{ emptyMessage }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<script lang="ts" setup>
import type { List } from "immutable";
import {
  nextTick,
  onMounted,
  onUpdated,
  ref,
  useTemplateRef,
  watch,
} from "vue";

import BinIcon from "@/assets/svg/BinIcon.vue";

const props = withDefaults(
  defineProps<{
    columns: List<string>;
    rows: List<List<string>>;
    /** One category list per row, shown after that row's name. */
    categoryLists: List<List<string>>;
    canDelete?: boolean;
    /** Centered across the table when `rows` is empty. */
    emptyMessage?: string;
  }>(),
  {
    canDelete: true,
    emptyMessage: undefined,
  },
);

const emit = defineEmits<{
  edit: [index: number];
  delete: [index: number];
}>();

const scroller = useTemplateRef("scroller");
/** Set only when more than four rows are rendered, so the body can scroll. */
const scrollMaxHeight = ref<string>();

async function fitFourRows(): Promise<void> {
  await nextTick();
  const root = scroller.value;
  if (root === null || props.rows.size <= 4) {
    scrollMaxHeight.value = undefined;
    return;
  }

  const header = root.querySelector("thead");
  const bodyRows = [...root.querySelectorAll("tbody tr")].slice(0, 4);
  if (header === null || bodyRows.length < 4) {
    scrollMaxHeight.value = undefined;
    return;
  }

  const height = Math.ceil(
    header.getBoundingClientRect().height +
      bodyRows.reduce(
        (sum, row) => sum + row.getBoundingClientRect().height,
        0,
      ),
  );
  const next = `${height}px`;
  if (scrollMaxHeight.value !== next) scrollMaxHeight.value = next;
}

onMounted(() => {
  void fitFourRows();
});
onUpdated(() => {
  void fitFourRows();
});
watch(
  () => props.rows.size,
  () => {
    void fitFourRows();
  },
);

const preprocessingLabels = ["Handle NA:", "Scale:", "Encode:"];

function categoryText(row: number): string {
  return props.categoryLists?.get(row)?.join(", ") ?? "";
}

/** Full name and categories, so a truncated cell can still be read on hover. */
function nameTitle(name: string, row: number): string {
  const categories = categoryText(row);
  if (categories === "") return name;
  return `${name} (${categories})`;
}

/** The labels stay upright and underlined; the configured values inherit the cell's italic style. */
function preprocessingParts(text: string): { label: string; value: string }[] {
  const bits = text.split(/(Handle NA:|Scale:|Encode:)/);
  const parts: { label: string; value: string }[] = [];

  for (let i = 0; i < bits.length; i++) {
    const label = bits[i];
    if (label === undefined || !preprocessingLabels.includes(label)) continue;
    parts.push({ label, value: (bits[i + 1] ?? "").replace(/\s+$/g, "") });
  }

  if (parts.length === 0) return [{ label: "", value: text }];
  return parts;
}
</script>
