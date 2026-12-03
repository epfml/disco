import * as fs from "node:fs/promises";
import * as path from "node:path";
import { List, Map } from "immutable";

import { Dataset, extractColumn } from "@epfml/discojs";
import type { DataFormat } from "@epfml/discojs";

import { load as loadCSV } from "./csv.js";
import { load as loadImage } from "./image.js";

/** An image file and the label it is given */
export interface LabeledImageFile {
  path: string;
  label: string;
}

// such as .DS_Store, which isn't an image
const isHidden = (name: string): boolean => name.startsWith(".");

/**
 * Images of a directory with one subdirectory per label, named after it.
 * Sorted by path, so that every call gives the same order.
 */
export async function listByFolder(
  dir: string,
): Promise<List<LabeledImageFile>> {
  const labels = (await fs.readdir(dir, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && !isHidden(entry.name),
  );

  const files = await Promise.all(
    labels.map(async ({ name: label }) =>
      (await fs.readdir(path.join(dir, label)))
        .filter((name) => !isHidden(name))
        .map((name) => ({ path: path.join(dir, label, name), label })),
    ),
  );

  return List(files.flat()).sortBy(({ path }) => path);
}

/**
 * Images listed by a CSV with `filename` and `label` columns, as the webapp
 * reads them: filenames have no extension, and the images are next to the CSV.
 * Kept in the CSV's order.
 */
export async function listByCSV(csv: string): Promise<List<LabeledImageFile>> {
  const dir = path.dirname(csv);

  let pathsByFilename = Map<string, List<string>>();
  for (const name of await fs.readdir(dir)) {
    if (isHidden(name) || name === path.basename(csv)) continue;
    const filename = path.parse(name).name;
    pathsByFilename = pathsByFilename.set(
      filename,
      (pathsByFilename.get(filename) ?? List()).push(path.join(dir, name)),
    );
  }

  let files = List<LabeledImageFile>();
  for await (const row of loadCSV(csv)) {
    const filename = extractColumn(row, "filename");

    const paths = pathsByFilename.get(filename);
    if (paths === undefined)
      throw new Error(`${filename}, listed in ${csv}, isn't in ${dir}`);
    const imagePath = paths.first();
    if (imagePath === undefined || paths.size > 1)
      throw new Error(`${filename} matches several files in ${dir}`);

    files = files.push({ path: imagePath, label: extractColumn(row, "label") });
  }
  return files;
}

/** Load the images of the given files, along with their labels */
export function load(
  files: Iterable<LabeledImageFile>,
): Dataset<DataFormat.Raw["image"]> {
  return new Dataset(files).map(
    async ({ path, label }): Promise<DataFormat.Raw["image"]> => [
      await loadImage(path),
      label,
    ],
  );
}
