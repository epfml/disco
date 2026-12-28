"use strict";

// @tensorflow/tfjs-node and @mapbox/node-pre-gyp delete folders with rimraf 2
// and 3, which depend on a vulnerable glob 7 and can't run without it. They
// only ever pass literal paths, never patterns, so fs.rm does the same job
// with the rimraf API they call and without glob.
const fs = require("node:fs");

// rimraf retried 3 times on EBUSY and similar errors, mostly hit on Windows
const options = { recursive: true, force: true, maxRetries: 3 };

/**
 * Deletes `path` recursively and calls back with the error, if any. Takes the
 * same arguments as rimraf 2 and 3, but ignores their options.
 */
function rimraf(path, ...args) {
  const callback = args.at(-1);
  fs.rm(path, options, callback);
}

/** Deletes `path` recursively, like rimraf 2 and 3's `sync`. */
rimraf.sync = (path) => fs.rmSync(path, options);

module.exports = rimraf;
