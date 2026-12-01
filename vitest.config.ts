import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["@disco/source"],
  },
  ssr: {
    resolve: {
      conditions: ["@disco/source"],
    },
  },
  test: {
    setupFiles: [
      "./testSetupImportTFJSNode.ts",
      "./discojs/testSetupTransformersCache.ts", // ran by every test worker to setup the custom cache
    ],
    projects: [
      {
        extends: true,
        test: {
          name: "discojs",
          include: ["discojs/**/*.spec.ts"],
          globalSetup: "./discojs/testSetupTransformersCache.ts", // caches GPT-2 before tests start
        },
      },
      {
        extends: true,
        test: { name: "discojs-node", include: ["discojs-node/**/*.spec.ts"] },
      },
      {
        extends: true,
        test: {
          name: "discojs-web",
          include: ["discojs-web/**/*.spec.ts"],
          environment: "jsdom",
        },
      },
      {
        extends: true,
        test: { name: "server", include: ["server/{src,tests}/**/*.spec.ts"] },
      },
    ],
  },
});
