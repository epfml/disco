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
        aggregation: { strategy: "mean", params: { weightBySamples: false } },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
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
      expect(model.extract().metricsNames).to.include("acc"); // Current every model needs to track the accuracy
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
        },
      });
  });
}

it("submits opting in to weighting by samples with mean aggregation", () => {
  visitAndFillTabularTaskBasics("weighted-task", "weighted title");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.contains("Warning: clients will share").should("not.exist");
  cy.get(
    "select[name='trainingInformation.aggregation.params.weightBySamples']",
  ).select("True");
  cy.contains("training samples with the server").should("be.visible");
  cy.get("select[name='trainingInformation.scheme']").select("decentralized");
  cy.contains("training samples with the other clients").should("be.visible");
  cy.get("select[name='trainingInformation.scheme']").select("federated");
  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task.trainingInformation.aggregation.params")
    .should("deep.equal", { weightBySamples: true });
});

it("does not submit weighting by samples when switching to local", () => {
  visitAndFillTabularTaskBasics("local-task", "local title");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.get(
    "select[name='trainingInformation.aggregation.params.weightBySamples']",
  ).select("True");
  cy.get("select[name='trainingInformation.scheme']").select("local");
  cy.contains("Weight contributions").should("not.exist");

  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task.trainingInformation.aggregation.params")
    .should("deep.equal", { weightBySamples: false });
});

it("does not submit the byzantine params when switching from byzantine to mean", () => {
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
    .its("request.body.task.trainingInformation.aggregation.params")
    .should("deep.equal", { weightBySamples: false });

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
        aggregation: { strategy: "mean", params: { weightBySamples: false } },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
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
        },
      });
  });
}

it("submits with FedProx local training strategy and custom mu composed with byzantine aggregation", () => {
  visitAndFillTabularTaskBasics(
    "fedprox-byzantine-task",
    "FedProx Byzantine title",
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
  cy.get("select[name='trainingInformation.training.strategy.name']").select(
    "fedprox",
  );
  cy.get("input[name='trainingInformation.training.strategy.params.mu']").type(
    "0.05",
  );

  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task")
    .then(deserializeTaskFromJSON)
    .should("deep.equal", {
      id: "fedprox-byzantine-task",
      dataType: "tabular",
      displayInformation: {
        title: "FedProx Byzantine title",
        summary: {
          preview: "preview",
          overview: "overview",
        },
        dataExample: [{ name: "name", data: "data" }],
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: {
          strategy: "byzantine",
          params: { clippingRadius: 2.5, maxIterations: 3, beta: 0.8 },
        },
        training: {
          strategy: {
            name: "fedprox",
            params: { mu: 0.05 },
          },
        },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
      },
    } satisfies Task<"tabular", "federated">);
});

it("falls back to default mu when FedProx is selected with empty mu", () => {
  visitAndFillTabularTaskBasics(
    "fedprox-default-task",
    "FedProx default title",
  );

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.get("select[name='trainingInformation.training.strategy.name']").select(
    "fedprox",
  );
  cy.get(
    "input[name='trainingInformation.training.strategy.params.mu']",
  ).should("have.value", "");

  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task")
    .then(deserializeTaskFromJSON)
    .should("deep.equal", {
      id: "fedprox-default-task",
      dataType: "tabular",
      displayInformation: {
        title: "FedProx default title",
        summary: {
          preview: "preview",
          overview: "overview",
        },
        dataExample: [{ name: "name", data: "data" }],
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: { strategy: "mean", params: { weightBySamples: false } },
        training: {
          strategy: {
            name: "fedprox",
            params: { mu: 0.01 },
          },
        },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
      },
    } satisfies Task<"tabular", "federated">);
});

it("does not submit training config when switching from fedprox back to standard", () => {
  visitAndFillTabularTaskBasics("fedprox-reset-task", "FedProx reset title");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.get("select[name='trainingInformation.training.strategy.name']").select(
    "fedprox",
  );
  cy.get("input[name='trainingInformation.training.strategy.params.mu']").type(
    "0.05",
  );
  cy.get("select[name='trainingInformation.training.strategy.name']").select(
    "standard",
  );
  cy.get(
    "input[name='trainingInformation.training.strategy.params.mu']",
  ).should("not.exist");

  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task.trainingInformation")
    .should("not.have.property", "training");

  cy.get("@posted")
    .its("request.body.task")
    .then(deserializeTaskFromJSON)
    .should("deep.equal", {
      id: "fedprox-reset-task",
      dataType: "tabular",
      displayInformation: {
        title: "FedProx reset title",
        summary: {
          preview: "preview",
          overview: "overview",
        },
        dataExample: [{ name: "name", data: "data" }],
      },
      trainingInformation: {
        scheme: "federated",
        aggregation: { strategy: "mean", params: { weightBySamples: false } },
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        inputColumns: ["input"],
        categoricalColumns: {},
        outputColumn: "output",
        tensorBackend: "tfjs",
      },
    } satisfies Task<"tabular", "federated">);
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

function fillRemainingTabularFieldsAndSubmit(): void {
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
  cy.get("select[name='model.loss']").select("hinge");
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
