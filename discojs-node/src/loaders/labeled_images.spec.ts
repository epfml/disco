import * as fs from "node:fs/promises";
import * as path from "node:path";
import sharp from "sharp";
import { withDir } from "tmp-promise";
import { describe, expect, it } from "vitest";

import { listByCSV, listByFolder, load } from "./labeled_images.js";

/** Write files of a tiny image, of the given width, at the given paths */
async function writeImages(
  dir: string,
  paths: string[],
  width = 2,
): Promise<void> {
  for (const p of paths) {
    await fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await sharp({
      create: { width, height: 1, channels: 3, background: "black" },
    }).toFile(path.join(dir, p));
  }
}

/** Run with a fresh directory, removed afterwards */
async function inDir(test: (dir: string) => Promise<void>): Promise<void> {
  await withDir(({ path }) => test(path), { unsafeCleanup: true });
}

describe("listByFolder", () => {
  it("labels each image after its folder, sorted by path", () =>
    inDir(async (dir) => {
      await writeImages(dir, ["dog/b.png", "cat/a.png", "dog/a.jpg"]);

      const files = await listByFolder(dir);

      expect(files.toArray()).toEqual([
        { path: path.join(dir, "cat", "a.png"), label: "cat" },
        { path: path.join(dir, "dog", "a.jpg"), label: "dog" },
        { path: path.join(dir, "dog", "b.png"), label: "dog" },
      ]);
    }));

  it("skips hidden files and files outside of label folders", () =>
    inDir(async (dir) => {
      await writeImages(dir, ["cat/a.png", "loose.png"]);
      await fs.writeFile(path.join(dir, "cat", ".DS_Store"), "");
      await fs.mkdir(path.join(dir, ".git"));

      const files = await listByFolder(dir);

      expect(files.map(({ path }) => path).toArray()).toEqual([
        path.join(dir, "cat", "a.png"),
      ]);
    }));
});

describe("listByCSV", () => {
  it("finds the images next to the CSV by filename, in the CSV's order", () =>
    inDir(async (dir) => {
      await writeImages(dir, ["a.png", "b.jpg"]);
      const csv = path.join(dir, "labels.csv");
      await fs.writeFile(csv, "filename,label\nb,dog\na,cat\n");

      const files = await listByCSV(csv);

      expect(files.toArray()).toEqual([
        { path: path.join(dir, "b.jpg"), label: "dog" },
        { path: path.join(dir, "a.png"), label: "cat" },
      ]);
    }));

  it("throws on a filename that matches no image", () =>
    inDir(async (dir) => {
      await writeImages(dir, ["a.png"]);
      const csv = path.join(dir, "labels.csv");
      await fs.writeFile(csv, "filename,label\na,cat\nmissing,dog\n");

      await expect(listByCSV(csv)).rejects.toThrow(/^missing, listed in/);
    }));

  it("throws on a filename that matches several images", () =>
    inDir(async (dir) => {
      // the CSV's filenames have no extension, so these can't be told apart
      await writeImages(dir, ["a.png", "a.jpg"]);
      const csv = path.join(dir, "labels.csv");
      await fs.writeFile(csv, "filename,label\na,cat\n");

      await expect(listByCSV(csv)).rejects.toThrow(/^a matches several files/);
    }));

  it("throws without the filename and label columns", () =>
    inDir(async (dir) => {
      await writeImages(dir, ["a.png"]);
      const csv = path.join(dir, "labels.csv");
      await fs.writeFile(csv, "file,class\na,cat\n");

      await expect(listByCSV(csv)).rejects.toThrow("filename not found");
    }));
});

describe("load", () => {
  it("loads each image along with its label", () =>
    inDir(async (dir) => {
      await writeImages(dir, ["a.png"], 3);

      const loaded = [];
      for await (const sample of load([
        { path: path.join(dir, "a.png"), label: "cat" },
      ]))
        loaded.push(sample);

      expect(loaded).toHaveLength(1);
      const [[image, label]] = loaded;
      expect(image.width).toBe(3);
      expect(label).toBe("cat");
    }));
});
