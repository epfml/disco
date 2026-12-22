import {
  deserializeTaskFromJSON,
  modelDecode,
  TFJS,
  type Task,
} from "@epfml/discojs";

import * as tf from "@tensorflow/tfjs";

it("submits a tabular task without privacy after switching it off", () => {
  visitAndFillTabularTaskBasics("id", "simple");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.contains("label", "Differential privacy")
    .find("input[type=checkbox]")
    .check();
  cy.get(
    "input[name='trainingInformation.precommunication.privacy.epsilon']",
  ).type("1");
  cy.get(
    "input[name='trainingInformation.precommunication.privacy.delta']",
  ).type("0.00005");
  cy.contains("label", "Differential privacy")
    .find("input[type=checkbox]")
    .uncheck();
  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task.trainingInformation")
    .should("not.have.property", "precommunication");

  cy.get("@posted")
    .its("request.body.task")
    .then(deserializeTaskFromJSON)
    .should("deep.equal", {
      id: "id",
      dataType: "tabular",
      displayInformation: {
        title: "simple",
        summary: {
          preview: "preview",
          overview: "overview",
        },
        dataExample: [{ name: "name", data: "data" }],
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: { strategy: "mean" },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
        metrics: ["accuracy"],
      },
    } satisfies Task<"tabular", "federated">);

  cy.get("@posted")
    .its("request.body.model")
    .then((bytes) => {
      expect(bytes).to.be.an("array");
      return modelDecode(Uint8Array.from(bytes as number[]));
    })
    .then((model) => {
      if (!(model instanceof TFJS)) throw new Error("expected a TFJS model");
      expect(model.extract().metricsNames).to.include("acc"); // default metric for hinge loss is accuracy
      model.dispose();
    });
});

for (const config of [
  {
    scheme: "federated",
    aggregation: {
      strategy: "byzantine",
      params: { clippingRadius: 2.5, maxIterations: 3, beta: 0.8 },
    },
  },
  {
    scheme: "decentralized",
    aggregation: {
      strategy: "secure",
      params: { maxShareValue: 250 },
    },
    maxConnectionRetry: 3,
    maxPeerConnectionTime: 60_000,
    maxModelSyncTime: 30_000,
  },
] as const) {
  it(`submits with custom aggregation parameters (${config.aggregation.strategy})`, () => {
    visitAndFillTabularTaskBasics("aggregation-task", "aggregation title");

    cy.get("select[name='trainingInformation.scheme']").select("decentralized");
    cy.get("select[name='trainingInformation.aggregation.strategy']").select(
      "secure",
    );
    cy.get("select[name='trainingInformation.scheme']").select("federated");
    cy.get("select[name='trainingInformation.aggregation.strategy']").should(
      "have.value",
      "mean",
    );
    cy.get(
      "select[name='trainingInformation.aggregation.strategy'] option[value='secure']",
    ).should("not.exist");
    cy.get("select[name='trainingInformation.aggregation.strategy']").select(
      "byzantine",
    );
    cy.get(
      "input[name='trainingInformation.aggregation.params.clippingRadius']",
    ).type("2.5");
    cy.get("select[name='trainingInformation.scheme']").select("decentralized");
    cy.get("select[name='trainingInformation.aggregation.strategy']").select(
      "secure",
    );
    cy.get(
      "input[name='trainingInformation.aggregation.params.maxShareValue']",
    ).type("250");
    cy.get("select[name='trainingInformation.scheme']").select(config.scheme);
    cy.get("select[name='trainingInformation.aggregation.strategy']").select(
      config.aggregation.strategy,
    );
    for (const [key, value] of Object.entries(config.aggregation.params)) {
      cy.get(
        `input[name='trainingInformation.aggregation.params.${key}']`,
      ).clear();
      cy.get(
        `input[name='trainingInformation.aggregation.params.${key}']`,
      ).type(String(value));
    }

    fillRemainingTabularFieldsAndSubmit();

    cy.wait("@posted")
      .its("request.body.task")
      .then(deserializeTaskFromJSON)
      .should("deep.equal", {
        id: "aggregation-task",
        dataType: "tabular",
        displayInformation: {
          title: "aggregation title",
          summary: {
            preview: "preview",
            overview: "overview",
          },
          dataExample: [{ name: "name", data: "data" }],
        },
        trainingInformation: {
          ...config,
          epochs: 10,
          batchSize: 5,
          roundDuration: 2,
          validationSplit: 0,
          minNbOfParticipants: 2,
          inputColumns: ["input"],
          categoricalColumns: {},
          outputColumn: "output",
          tensorBackend: "tfjs",
          metrics: ["accuracy"],
        },
      });
  });
}

it("does not submit aggregation.params when switching from byzantine to mean", () => {
  visitAndFillTabularTaskBasics(
    "aggregation-reset-task",
    "aggregation reset title",
  );

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.get("select[name='trainingInformation.aggregation.strategy']").select(
    "byzantine",
  );
  cy.get(
    "input[name='trainingInformation.aggregation.params.clippingRadius']",
  ).type("2.5");
  cy.get(
    "input[name='trainingInformation.aggregation.params.maxIterations']",
  ).type("3");
  cy.get("input[name='trainingInformation.aggregation.params.beta']").type(
    "0.8",
  );

  cy.get("select[name='trainingInformation.aggregation.strategy']").select(
    "mean",
  );
  cy.get(
    "input[name='trainingInformation.aggregation.params.clippingRadius']",
  ).should("not.exist");

  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task.trainingInformation.aggregation")
    .should("not.have.property", "params");

  cy.get("@posted")
    .its("request.body.task")
    .then(deserializeTaskFromJSON)
    .should("deep.equal", {
      id: "aggregation-reset-task",
      dataType: "tabular",
      displayInformation: {
        title: "aggregation reset title",
        summary: {
          preview: "preview",
          overview: "overview",
        },
        dataExample: [{ name: "name", data: "data" }],
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: { strategy: "mean" },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
        metrics: ["accuracy"],
      },
    } satisfies Task<"tabular", "federated">);
});

for (const config of [
  {
    scheme: "federated",
    aggregation: {
      strategy: "byzantine",
      params: { clippingRadius: 1.0, maxIterations: 1, beta: 0.9 },
    },
  },
  {
    scheme: "decentralized",
    aggregation: {
      strategy: "secure",
      params: { maxShareValue: 100 },
    },
    maxConnectionRetry: 3,
    maxPeerConnectionTime: 60_000,
    maxModelSyncTime: 30_000,
  },
] as const) {
  it(`falls back to default aggregation parameters (${config.aggregation.strategy})`, () => {
    visitAndFillTabularTaskBasics(
      "aggregation-default-task",
      "aggregation default title",
    );

    cy.get("select[name='trainingInformation.scheme']").select(config.scheme);
    cy.get("select[name='trainingInformation.aggregation.strategy']").select(
      config.aggregation.strategy,
    );
    for (const key of Object.keys(config.aggregation.params)) {
      cy.get(
        `input[name='trainingInformation.aggregation.params.${key}']`,
      ).type("2");
      cy.get(
        `input[name='trainingInformation.aggregation.params.${key}']`,
      ).clear();
    }

    fillRemainingTabularFieldsAndSubmit();

    cy.wait("@posted")
      .its("request.body.task.trainingInformation.aggregation.params")
      .should("deep.equal", config.aggregation.params);

    cy.get("@posted")
      .its("request.body.task")
      .then(deserializeTaskFromJSON)
      .should("deep.equal", {
        id: "aggregation-default-task",
        dataType: "tabular",
        displayInformation: {
          title: "aggregation default title",
          summary: {
            preview: "preview",
            overview: "overview",
          },
          dataExample: [{ name: "name", data: "data" }],
        },
        trainingInformation: {
          ...config,
          epochs: 10,
          batchSize: 5,
          roundDuration: 2,
          validationSplit: 0,
          minNbOfParticipants: 2,
          inputColumns: ["input"],
          categoricalColumns: {},
          outputColumn: "output",
          tensorBackend: "tfjs",
          metrics: ["accuracy"],
        },
      });
  });
}

it("filters metrics by loss, preserves compatible choices, and compiles them into the model", () => {
  visitAndFillTabularTaskBasics("regression-task", "regression title");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  fillRemainingTabularFieldsAndSubmit({
    configureLossAndMetrics() {
      cy.get("select[name='model.loss']").select("hinge");
      cy.get(
        "input[name='trainingInformation.metrics'][value='accuracy']",
      ).should("be.checked");

      cy.get("select[name='model.loss']").select("meanSquaredError");
      cy.get(
        "input[name='trainingInformation.metrics'][value='accuracy']",
      ).should("not.exist");
      cy.get("input[name='trainingInformation.metrics'][value='mae']").should(
        "be.checked",
      );
      cy.get("input[name='trainingInformation.metrics'][value='mse']").check();

      cy.get("select[name='model.loss']").select("meanAbsoluteError");
      cy.get("input[name='trainingInformation.metrics'][value='mae']").should(
        "be.checked",
      );
      cy.get("input[name='trainingInformation.metrics'][value='mse']").should(
        "be.checked",
      );
    },
  });

  cy.wait("@posted")
    .its("request.body.task.trainingInformation.metrics")
    .should("deep.equal", ["mae", "mse"]);

  cy.get("@posted")
    .its("request.body.model")
    .then((bytes) => modelDecode(Uint8Array.from(bytes as number[])))
    .then((model) => {
      if (!(model instanceof TFJS)) throw new Error("expected a TFJS model");
      expect(model.extract().metricsNames).to.deep.equal([
        "loss",
        "mae",
        "mse",
      ]);
      model.dispose();
    });
});

it("allows submitting a loss-only task with no extra metrics", () => {
  visitAndFillTabularTaskBasics("loss-only-task", "loss only title");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  fillRemainingTabularFieldsAndSubmit({
    configureLossAndMetrics() {
      cy.get("select[name='model.loss']").select("meanSquaredError");
      cy.get(
        "input[name='trainingInformation.metrics'][value='mae']",
      ).uncheck();
      cy.get("input[name='trainingInformation.metrics']:checked").should(
        "have.length",
        0,
      );
    },
  });

  cy.wait("@posted")
    .its("request.body.task.trainingInformation.metrics")
    .should("deep.equal", []);

  cy.get("@posted")
    .its("request.body.model")
    .then((bytes) => modelDecode(Uint8Array.from(bytes as number[])))
    .then((model) => {
      if (!(model instanceof TFJS)) throw new Error("expected a TFJS model");
      expect(model.extract().metricsNames).to.deep.equal(["loss"]);
      model.dispose();
    });
});

function visitAndFillTabularTaskBasics(id: string, title: string): void {
  cy.intercept(
    { hostname: "server", pathname: "tasks", method: "POST" },
    { statusCode: 200 },
  ).as("posted");

  cy.visit("/create");

  cy.get("form").should("be.visible"); // Wait for the form to be fully loaded

  cy.get("input[name='id']").type(id);
  cy.get("select[name='dataType']").select("tabular");

  cy.get("input[name='displayInformation.title']").type(title);
  cy.get("input[name='displayInformation.summary.preview']").type("preview");
  cy.get("textarea[name='displayInformation.summary.overview']").type(
    "overview",
  );
  cy.contains("Example tabular data").within(() => {
    cy.contains("add example").click();
    cy.get("input[name='displayInformation.dataExample[0].name']").type("name");
    cy.get("input[name='displayInformation.dataExample[0].data']").type("data");
  });
}

function fillRemainingTabularFieldsAndSubmit(options?: {
  configureLossAndMetrics?: () => void;
}): void {
  cy.get("input[name='trainingInformation.epochs']").type("10");
  cy.get("input[name='trainingInformation.batchSize']").type("5");
  cy.get("input[name='trainingInformation.roundDuration']").type("2");
  cy.get("input[name='trainingInformation.validationSplit']").type("0");
  cy.get("input[name='trainingInformation.minNbOfParticipants']").type("2");
  cy.contains("Input columns names").within(() => {
    cy.get("input[name='trainingInformation.inputColumns[0]']").type("input");
  });
  cy.get("input[name='trainingInformation.outputColumn']").type("output");

  const model = tf.sequential({
    layers: [
      tf.layers.conv2d({
        inputShape: [32, 32, 3],
        kernelSize: 3,
        filters: 16,
        activation: "relu",
      }),
    ],
  });
  model.compile({ loss: "hinge", optimizer: "sgd" });
  cy.wrap(getArtifacts(model))
    .then((artifacts) => JSON.stringify(artifacts))
    .then((json) => new TextEncoder().encode(json))
    .then((raw) =>
      cy.get("input[type='file']").selectFile(new Uint8Array(raw), {
        force: true, // input is hidden
      }),
    );
  if (options?.configureLossAndMetrics !== undefined) {
    options.configureLossAndMetrics();
  } else {
    cy.get("select[name='model.loss']").select("hinge");
  }
  cy.get("select[name='model.optimizer.name']").select("sgd");
  cy.get("input[name='model.optimizer.learningRate']").type("0.01");

  cy.get("button[type='submit']").click();
}

async function getArtifacts(
  model: tf.LayersModel,
): Promise<tf.io.ModelArtifacts & { weightsManifest: never[] }> {
  let resolveArtifacts: (_: tf.io.ModelArtifacts) => void;
  const ret = new Promise<tf.io.ModelArtifacts>((resolve) => {
    resolveArtifacts = resolve;
  });

  await model.save(
    {
      save: (artifacts) => {
        resolveArtifacts(artifacts);
        return Promise.resolve({
          modelArtifactsInfo: {
            dateSaved: new Date(),
            modelTopologyType: "JSON",
          },
        });
      },
    },
    { includeOptimizer: true },
  );

  return {
    ...(await ret),
    weightsManifest: [], // required by tf.loadLayersModel
  };
}
