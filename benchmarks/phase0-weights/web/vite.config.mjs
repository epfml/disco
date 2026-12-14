// Bundles web/entry.mjs against one `discojs` build: BUILD=tfjs for the
// baseline, BUILD=plain for the repository's.
import { fileURLToPath } from "node:url";

const build = process.env.BUILD;
if (build !== "tfjs" && build !== "plain")
  throw new Error("set BUILD to tfjs or plain");
const here = fileURLToPath(new URL(".", import.meta.url));

export default {
  root: here,
  logLevel: "warn",
  resolve: {
    alias: {
      "discojs-under-test":
        build === "tfjs"
          ? `${here}../baseline/discojs`
          : `${here}../../../discojs`,
    },
  },
  define: {
    __BUILD__: JSON.stringify(build),
    // some dependencies read it, and library mode doesn't replace it
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  build: {
    outDir: `dist-${build}`,
    emptyOutDir: true,
    minify: false,
    lib: {
      entry: `${here}entry.mjs`,
      // a classic script, so the page doesn't depend on module loading
      formats: ["iife"],
      name: "bench",
      fileName: () => "bench.js",
    },
  },
};
