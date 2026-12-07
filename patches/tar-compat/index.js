"use strict";

// @tensorflow/tfjs-node and @mapbox/node-pre-gyp install by piping downloaded
// archives into tar 7's writable streams. tar 8 removed them and reads the
// archive from an async iterable instead, so this keeps the tar 7 API they use
// on top of tar 8. Patching the packages themselves is not an option: pnpm
// adds "patch_hash=" to their folder name and make cannot build tfjs-node's
// addon from a path containing "=", which happens on every platform without a
// prebuilt binary (macOS, Windows).
const { PassThrough, Writable } = require("node:stream");
const tar = require("tar");

/**
 * Returns a writable stream that extracts the tar archive written to it.
 * It emits "close" once every entry is on disk and "error" if extraction fails.
 */
function extract(options) {
  const input = new PassThrough();
  const extraction = tar.extract({ ...options, input });

  const stream = new Writable({
    write: (chunk, encoding, callback) =>
      input.write(chunk, encoding, callback),
    final: (callback) => {
      input.end();
      extraction.then(() => callback(), callback);
    },
  });
  // otherwise writes would wait forever on an extraction that already failed
  extraction.catch((error) => stream.destroy(error));

  return stream;
}

module.exports = { extract, x: extract };
