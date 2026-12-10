import type { List } from "immutable";
import { z } from "zod";

// schema for storing stats of each column computed from the training rows
export const columnStatsSchema = z
  .object({
    means: z.record(z.string(), z.number()),
    stds: z.record(z.string(), z.number().nonnegative()),
    mins: z.record(z.string(), z.number()),
    maxs: z.record(z.string(), z.number()),
    maxAbs: z.record(z.string(), z.number().nonnegative()),
    modes: z.record(z.string(), z.string().min(1)),
  })
  .strict(); // TODO: add refine, e.g. "stds should be defined for the same columns as means (but not the other way around)", "mins and maxs should be defined for the same columns"

export type ColumnStats = z.infer<typeof columnStatsSchema>;

// schema for defining missing handling method for a numerical column
const numericalMissingSchema = z.union([
  z.object({ handling: z.literal("raise") }),
  z.object({ handling: z.literal("delete-row") }),
  z.object({
    handling: z.literal("impute"),
    strategy: z.literal("mean"),
  }),
  z.object({
    handling: z.literal("impute"),
    strategy: z.literal("constant"),
    value: z.number(),
  }),
]);

// schema for defining missing handling method for a categorical column
const categoricalMissingSchema = z.union([
  z.object({ handling: z.literal("raise") }),
  z.object({ handling: z.literal("delete-row") }),
  z.object({
    handling: z.literal("impute"),
    strategy: z.literal("mode"),
  }),
  z.object({
    handling: z.literal("impute"),
    strategy: z.literal("constant"),
    value: z.string().min(1),
  }),
]);

// schema for defining scaling method for numerical columns
const scalingSchema = z.enum([
  "standardization",
  "none",
  "min-max",
  "max-absolute",
]);

// schema for defining encoding method for categorical columns
const encodingSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("one-hot") }),
  z.object({
    method: z.literal("hash"),
    binCount: z.number().int().positive(),
  }),
]);

// schema for defining info on a numerical or categorical column (input or output)
// TODO: incoperate rules, such as: if categories exists, must be length > 1 or
export const columnInfoSchema = z
  .object({
    name: z.string().trim().min(1),
    categories: z.array(z.string().trim().min(1)), // if no categories, the column is numerical
    preprocessConfig: z
      .object({
        missing: z.union([numericalMissingSchema, categoricalMissingSchema]),
        encoding: encodingSchema.optional(),
        scaling: scalingSchema.optional(),
      })
      .strict(),
  })
  .strict();

// type for any column's definition and preprocessing config
export type ColumnInfo = z.infer<typeof columnInfoSchema>;

// type for a row of a tabular dataset
type Row = Partial<Record<string, string>>;

/**
 * Return the named field of an object with string values
 *
 * @throws if the named field isn't there
 */
export function extractColumn(row: Row, column: string): string {
  const raw = row[column];
  if (raw === undefined) throw new Error(`${column} not found in row`);
  return raw;
}

/**
 * Whether a CSV cell should be considered as missing data
 *
 * Absent, blank and "NaN" cells are missing.
 */
export function isMissingValue(raw: string | undefined): boolean {
  if (raw === undefined) return true;

  const trimmed = raw.trim();
  return trimmed === "" || trimmed.toLowerCase() === "nan";
}

/**
 * Return the named field of an object with string values
 *
 * @throws if the named field isn't there or is missing data
 */
export function extractValue(row: Row, column: string): string {
  const raw = extractColumn(row, column);
  if (isMissingValue(raw))
    throw new Error(`missing value in column "${column}"`);
  return raw;
}

/**
 * Return the index of the element in the given list
 *
 * @throws if not found
 */
export function indexInList(
  element: string,
  elements: List<string> | Array<string>,
): number {
  const ret = elements.indexOf(element);
  if (ret === -1) throw new Error(`${element} not found in list`);
  return ret;
}

// helper function to check if a column is categorical or numerical
function isCategoricalColumn(columnInfo: ColumnInfo): boolean {
  return !(
    columnInfo.categories === undefined || columnInfo.categories.length === 0
  );
}

/**
 * Categories of a categorical column. An empty list is a numerical column.
 *
 * @throws if the column has no categories
 */
export function getCategories(columnInfo: ColumnInfo): string[] {
  if (columnInfo.categories === undefined || columnInfo.categories.length === 0)
    throw new Error(`column "${columnInfo.name}" has no categories`);
  return columnInfo.categories;
}

/**
 * Convert a string to a number
 *
 * @throws if it isn't written as a number
 */
function convertToNumber(raw: string): number {
  const num = Number.parseFloat(raw);
  if (Number.isNaN(num)) throw new Error(`unable to parse "${raw}" as number`);
  return num;
}

/**
 * Whether a row should be dropped because it contains a missing value in a column with "delete-row" missing handling method.
 *
 * @throws if `columnsWithDeleteRowMethod` is empty
 */
export function shouldBeDeletedRow(
  row: Row,
  columnsWithDeleteRowMethod: readonly string[],
): boolean {
  if (columnsWithDeleteRowMethod.length === 0)
    throw new Error("no columns with 'delete-row' missing handling method");
  return columnsWithDeleteRowMethod.some((column) =>
    isMissingValue(row[column]),
  );
}

// Column names whose missing-value handling method is "delete-row"
export function deleteRowColumnNames(
  columnsInfo: readonly ColumnInfo[],
): string[] {
  return columnsInfo
    .filter(
      (columnInfo) =>
        columnInfo.preprocessConfig.missing.handling === "delete-row",
    )
    .map((columnInfo) => columnInfo.name);
}

// ---------------------------------------------------------------------------
// COMPUTING COLUMN STATS
// ---------------------------------------------------------------------------

type SumCount = { sum: number; count: number };
type WelfordState = { mean: number; squaredDiffSum: number; count: number };
type BoundsState = { min: number; max: number; seen: boolean };
type AbsState = { maxAbs: number; seen: boolean };
type CategoryCounts = {
  order: readonly string[];
  counts: Record<string, number>;
};

/**
 * Compute the statistics each input column's preprocessing needs.
 *
 * Rows are streamed in a single pass so that the dataset doesn't need to fit in memory.
 *
 * @throws if a required statistic has no observed value
 */
export async function computeColumnStats(
  rows: AsyncIterable<Row>,
  columnsInfo: readonly ColumnInfo[],
  outputColumn: string,
): Promise<ColumnStats> {
  // get infor of input columns
  const inputColumnsInfo = columnsInfo.filter(
    (columnInfo) => columnInfo.name !== outputColumn,
  );

  // stores states needed for computing stats
  const meanState: Record<string, SumCount> = {};
  const welfordState: Record<string, WelfordState> = {};
  const boundsState: Record<string, BoundsState> = {};
  const absState: Record<string, AbsState> = {};
  const categoryCounts: Record<string, CategoryCounts> = {};

  // stores column names for columns that need specific stats for imputation or scaling
  const meanCols: string[] = []; //stores column names for columns that need MEAN as stat for imputation or scaling
  const meanStdCols: string[] = [];
  const minMaxCols: string[] = [];
  const maxAbsCols: string[] = [];
  const modeCols: string[] = [];

  // identify stat needs of each column, then 1) group columns by needed stat types, 2) initialize states for computing stats
  for (const columnInfo of inputColumnsInfo) {
    // get configuration of handling missing values and scaling method for the column
    const { missing, scaling } = columnInfo.preprocessConfig;

    // identify needed stats if column is categorical
    if (isCategoricalColumn(columnInfo)) {
      // if mode is needed for categroical column, initialize categoryCounts state for respective column
      if (missing.handling === "impute" && missing.strategy === "mode") {
        modeCols.push(columnInfo.name);
        const counts: Record<string, number> = Object.create(null);
        for (const category of columnInfo.categories) counts[category] = 0;
        categoryCounts[columnInfo.name] = {
          order: columnInfo.categories,
          counts,
        };
      }
      continue;
    }

    // identify needed stats if column is numerical
    if (scaling === "standardization") {
      meanStdCols.push(columnInfo.name);
      welfordState[columnInfo.name] = { mean: 0, squaredDiffSum: 0, count: 0 };
    } else if (missing.handling === "impute" && missing.strategy === "mean") {
      //ensures that mean is not computed again for columns where standardization and mean imputation is used
      meanCols.push(columnInfo.name);
      meanState[columnInfo.name] = { sum: 0, count: 0 };
    }
    if (scaling === "min-max") {
      minMaxCols.push(columnInfo.name);
      boundsState[columnInfo.name] = { min: 0, max: 0, seen: false };
    }
    if (scaling === "max-absolute") {
      maxAbsCols.push(columnInfo.name);
      absState[columnInfo.name] = { maxAbs: 0, seen: false };
    }
  }

  // chedck if "delete-row" missing handling method is selected for any column
  const columnsWithDeleteRowMethod = deleteRowColumnNames(columnsInfo);
  const isDeleteRowMethodSelected = columnsWithDeleteRowMethod.length > 0;

  // stream rows and compute stats depending on identified need by updating states
  for await (const row of rows) {
    // skip row if "delete-row" missing handling method is selected for the column and the row contains a missing value in the column
    if (
      isDeleteRowMethodSelected &&
      shouldBeDeletedRow(row, columnsWithDeleteRowMethod)
    )
      continue;

    // update states for columns that need specific stats for imputation or scaling
    for (const col of meanCols)
      addToMean(meanState[col], observedNumber(row, col));
    for (const col of meanStdCols)
      addToWelford(welfordState[col], observedNumber(row, col));
    for (const col of minMaxCols)
      addToBounds(boundsState[col], observedNumber(row, col));
    for (const col of maxAbsCols)
      addToMaxAbs(absState[col], observedNumber(row, col));
    for (const col of modeCols)
      countCategory(categoryCounts[col], observedCategory(row, col));
  }

  // compute stats for each column based on states and construct final ColumnStats object
  const stats: ColumnStats = {
    means: {},
    stds: {},
    mins: {},
    maxs: {},
    maxAbs: {},
    modes: {},
  };
  for (const col of meanCols) {
    const state = meanState[col];
    if (state === undefined || state.count === 0)
      throw new Error(`no observed values for column "${col}"`);
    stats.means[col] = state.sum / state.count;
  }
  for (const col of meanStdCols) {
    const state = welfordState[col];
    if (state === undefined || state.count === 0)
      throw new Error(`no observed values for column "${col}"`);
    stats.means[col] = state.mean;
    stats.stds[col] = Math.sqrt(state.squaredDiffSum / state.count);
  }
  for (const col of minMaxCols) {
    const state = boundsState[col];
    if (state === undefined || !state.seen)
      throw new Error(`no observed values for column "${col}"`);
    stats.mins[col] = state.min;
    stats.maxs[col] = state.max;
  }
  for (const col of maxAbsCols) {
    const state = absState[col];
    if (state === undefined || !state.seen)
      throw new Error(`no observed values for column "${col}"`);
    stats.maxAbs[col] = state.maxAbs;
  }
  for (const col of modeCols) {
    const state = categoryCounts[col];
    if (state === undefined)
      throw new Error(`no observed values for column "${col}"`);
    let best: string | undefined;
    let bestCount = -1;
    for (const category of state.order) {
      const count = state.counts[category];
      if (count !== undefined && count > bestCount) {
        // handling ties by choosing the firstly mentioned category in ColumnInfo with the highest count
        best = category;
        bestCount = count;
      }
    }
    if (best === undefined || bestCount <= 0)
      throw new Error(
        `unable to compute the mode of column "${col}": no observed values`,
      );
    stats.modes[col] = best;
  }

  return stats;
}

// helper to handle missing values for stats computation for categorical column
function observedCategory(row: Row, column: string): string | undefined {
  const raw = row[column];
  if (isMissingValue(raw)) return undefined;
  return raw;
}
// helper to handle missing values for stats computation in case of numerical column
function observedNumber(row: Row, column: string): number | undefined {
  const raw = row[column];
  if (raw === undefined || isMissingValue(raw)) return undefined;
  return convertToNumber(raw);
}

// helper to update the mean state
function addToMean(
  state: SumCount | undefined,
  value: number | undefined,
): void {
  if (state === undefined || value === undefined) return;
  state.sum += value;
  state.count++;
}

// helper to update the state for computing the mean and variance using the Welford algorithm
function addToWelford(
  state: WelfordState | undefined,
  value: number | undefined,
): void {
  if (state === undefined || value === undefined) return;
  state.count++;

  // m_n = m_{n-1} + (x_n - m_{n-1}) / n
  // each value moves the mean towards itself by 1/n of the gap
  const delta = value - state.mean;
  const updatedMean = state.mean + delta / state.count;

  // gap to the previous mean times gap to the updated mean,
  // summed over the rows it equals the sum of (x - final mean)²
  state.squaredDiffSum += delta * (value - updatedMean);
  state.mean = updatedMean;
}

// helper to update the state for min and max bounds
function addToBounds(
  state: BoundsState | undefined,
  value: number | undefined,
): void {
  if (state === undefined || value === undefined) return;
  if (!state.seen) {
    state.min = value;
    state.max = value;
    state.seen = true;
    return;
  }
  state.min = Math.min(state.min, value);
  state.max = Math.max(state.max, value);
}

// helper to update the state for max absolute value
function addToMaxAbs(
  state: AbsState | undefined,
  value: number | undefined,
): void {
  if (state === undefined || value === undefined) return;
  state.maxAbs = Math.max(state.maxAbs, Math.abs(value));
  state.seen = true;
}

// helper to count the occurrences of each category of a categorical column
function countCategory(
  state: CategoryCounts | undefined,
  raw: string | undefined,
): void {
  if (state === undefined || raw === undefined) return;
  if (!Object.hasOwn(state.counts, raw)) return;
  state.counts[raw]++;
}

// ---------------------------------------------------------------------------
// PREPROCESS TABULAR DATA
// ---------------------------------------------------------------------------

/**
 * Preprocess one row's feature columns.
 *
 * The label is skipped. Its class index is applied in `preprocess`.
 * A delete-row column drops the row before this is called.
 */
export function preprocessRow(
  row: Row,
  columnsInfo: readonly ColumnInfo[],
  outputColumnName: string,
  stats?: ColumnStats,
): number[] {
  return columnsInfo.flatMap((columnInfo) => {
    if (columnInfo.name === outputColumnName) return []; //TODO: allow output column to be preprocessed
    return preprocessRowValue(row, columnInfo, stats);
  });
}

/**
 * Preprocess one cell: missing values, then encoding, then scaling.
 */
function preprocessRowValue(
  row: Row,
  columnInfo: ColumnInfo,
  stats: ColumnStats | undefined,
): number[] {
  let value = row[columnInfo.name];

  // preprocess: missing values
  if (isMissingValue(value)) {
    switch (columnInfo.preprocessConfig.missing.handling) {
      case "delete-row": // rows with missing values in columns with "delete-row" missing handling method are filtered out before this function is called
        throw new Error(
          `row with a missing "${columnInfo.name}" should have been removed`,
        );
      case "raise":
        throw new Error(
          `missing values not allowed: found missing value in column "${columnInfo.name}"`,
        );
      case "impute":
        value = imputedValue(columnInfo, stats);
    }
  }
  if (value === undefined)
    throw new Error(
      `missing value handling failed in column "${columnInfo.name}"`,
    );

  if (isCategoricalColumn(columnInfo)) return encodeCategory(value, columnInfo); // preprocess: encoding categorical value (one-hot or hash encoding)
  return [scale(convertToNumber(value), columnInfo, stats)]; // preprocess: scale numerical value (standardization, min-max or max-absolute scaling)
}

// helper function for 'preprocessRowValue' to impute missing value with mean, mode or constant value
function imputedValue(
  column: ColumnInfo,
  stats: ColumnStats | undefined,
): string {
  // get config for missing values handling
  const { missing } = column.preprocessConfig;
  if (missing.handling !== "impute")
    throw new Error(
      `imputation not possible: missing configuration for column "${column.name}"`,
    );

  // impute missing value with constant value
  if (missing.strategy === "constant") return String(missing.value);

  // impute missing value with mode (only possible for categorical columns)
  if (isCategoricalColumn(column)) {
    const mode = stats?.modes[column.name];
    if (mode === undefined)
      throw new Error(`mode is not defined for column "${column.name}"`);
    return mode;
  }

  // impute missing value with the mean (only possible for numerical columns)
  if (missing.strategy !== "mean")
    throw new Error(
      `imputation with ${missing.strategy} failed for column "${column.name}"`,
    );
  const mean = stats?.means[column.name];
  if (mean === undefined)
    throw new Error(`imputation with mean failed for column "${column.name}"`);
  return String(mean);
}

// helper function for 'preprocessRowValue' to scale numerical value (standardization, min-max or max-absolute scaling)
function scale(
  value: number,
  column: ColumnInfo,
  stats: ColumnStats | undefined,
): number {
  // get config for scaling
  const { scaling } = column.preprocessConfig;
  if (scaling === undefined)
    throw new Error(`scaling is not defined for column "${column.name}"`);
  if (scaling === "none" || stats === undefined) return value;

  // scale row value based on configuration
  const name = column.name;
  switch (scaling) {
    case "standardization": {
      const mean = stats.means[name];
      const std = stats.stds[name];
      if (mean === undefined || std === undefined)
        throw new Error(
          `standardization statistics are not defined for column "${name}"`,
        );
      if (std === 0) return 0;
      return (value - mean) / std;
    }
    case "min-max": {
      const min = stats.mins[name];
      const max = stats.maxs[name];
      if (min === undefined || max === undefined)
        throw new Error(
          `min-max statistics are not defined for column "${name}"`,
        );
      if (max === min) return 0;
      return (value - min) / (max - min);
    }
    case "max-absolute": {
      const maxAbs = stats.maxAbs[name];
      if (maxAbs === undefined)
        throw new Error(
          `max-absolute statistic is not defined for column "${name}"`,
        );
      if (maxAbs === 0) return 0;
      return value / maxAbs;
    }
  }
}

// helper function for 'preprocessRowValue' to encode categorical value (one-hot or hash encoding)
function encodeCategory(raw: string, column: ColumnInfo): number[] {
  const { encoding } = column.preprocessConfig;
  if (encoding === undefined)
    throw new Error(`encoding is not defined for column "${column.name}"`);
  if (encoding.method === "hash") return hashEncode(raw, encoding.binCount);
  return oneHotEncode(raw, column.categories);
}

// helper function for 'encodeCategory' to encode categorical value using one-hot encoding
function oneHotEncode(value: string, categories: readonly string[]): number[] {
  const index = categories.indexOf(value);
  if (index === -1)
    throw new Error(`"${value}" is not a valid category for this column`);

  return categories.map((_, categoryIndex) =>
    categoryIndex === index ? 1 : 0,
  );
}

/**
 * helper function for 'encodeCategory' to encode categorical value using hash trick with the signed 32-bit version of Murmurhash3
 * as done in Sklearn: https://github.com/scikit-learn/scikit-learn/blob/main/sklearn/feature_extraction/_hash.py#L21
 */
function hashEncode(value: string, binCount: number): number[] {
  const bin = murmurhash3_32(value, 0) % binCount;
  return Array.from({ length: binCount }, (_, index) =>
    index === bin ? 1 : 0,
  );
}

/**
 * Murmurhash3 implementation
 *
 * SOURCE: https://github.com/asadbek064/MurmurHash3TS/blob/main/murmhash_32.ts
 * LICENSE: MIT
 *
 * @param key - The string to hash
 * @param seed - The seed for the hash function
 * @returns The 32-bit integer hash of the string
 */
function murmurhash3_32(key: string, seed: number): number {
  const rem = key.length & 3;
  const bytes = key.length - rem;
  let h1 = seed;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let i = 0;
  let k1 = 0;

  while (i < bytes) {
    k1 =
      (key.charCodeAt(i) & 0xff) |
      ((key.charCodeAt(++i) & 0xff) << 8) |
      ((key.charCodeAt(++i) & 0xff) << 16) |
      ((key.charCodeAt(++i) & 0xff) << 24);
    i++;

    k1 =
      ((k1 & 0xffff) * c1 + ((((k1 >>> 16) * c1) & 0xffff) << 16)) & 0xffffffff;
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 =
      ((k1 & 0xffff) * c2 + ((((k1 >> 16) * c2) & 0xffff) << 16)) & 0xffffffff;

    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);

    const h1b =
      ((h1 & 0xffff) * 5 + ((((h1 >>> 16) * 5) & 0xffff) << 16)) & 0xffffffff;
    h1 = (h1b & 0xffff) + 0x6b64 + (((h1b >>> 16) + 0xe654) << 16);
  }

  k1 = 0;

  switch (rem) {
    case 3:
      k1 ^= (key.charCodeAt(i + 2) & 0xff) << 16;
    case 2:
      k1 ^= (key.charCodeAt(i + 1) & 0xff) << 8;
    case 1:
      k1 ^= key.charCodeAt(i) & 0xff;
      k1 =
        ((k1 & 0xffff) * c1 + ((((k1 >>> 16) * c1) & 0xffff) << 16)) &
        0xffffffff;
      k1 = (k1 << 15) | (k1 >>> 17);
      k1 =
        ((k1 & 0xffff) * c2 + ((((k1 >>> 16) * c2) & 0xffff) << 16)) &
        0xffffffff;
      h1 ^= k1;
  }

  h1 ^= key.length;

  h1 ^= h1 >>> 16;
  h1 =
    ((h1 & 0xffff) * 0x85ebca6b +
      ((((h1 >>> 16) * 0x85ebca6b) & 0xffff) << 16)) &
    0xffffffff;
  h1 ^= h1 >>> 13;
  h1 =
    ((h1 & 0xffff) * 0xc2b2ae35 +
      ((((h1 >>> 16) * 0xc2b2ae35) & 0xffff) << 16)) &
    0xffffffff;
  h1 ^= h1 >>> 16;

  return h1 >>> 0;
}
