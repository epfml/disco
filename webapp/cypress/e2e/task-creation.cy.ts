import {
  deserializeTaskFromJSON,
  modelDecode,
  TFJS,
  type Task,
} from "@epfml/discojs";

import * as tf from "@tensorflow/tfjs";

it("submits with tabular task", () => {
  visitAndFillTabularTaskBasics("id", "simple");

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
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
        aggregationStrategy: "mean",
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        columnsInfo: [
          {
            name: "input",
            categories: [],
            preprocessConfig: {
              missing: { handling: "raise" },
              scaling: "standardization",
            },
          },
          {
            name: "output",
            categories: ["0", "1"],
            preprocessConfig: {
              missing: { handling: "raise" },
              encoding: { method: "one-hot" },
            },
          },
        ],
        outputColumnName: "output",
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

for (const aggregation of [
  {
    scheme: "federated",
    aggregationStrategy: "byzantine",
    aggregationParams: { clippingRadius: 2.5, maxIterations: 3, beta: 0.8 },
  },
  {
    scheme: "decentralized",
    aggregationStrategy: "secure",
    aggregationParams: { maxShareValue: 250 },
    maxConnectionRetry: 3,
    maxPeerConnectionTime: 60_000,
    maxModelSyncTime: 30_000,
  },
] as const) {
  it(`submits with custom aggregation parameters (${aggregation.aggregationStrategy})`, () => {
    visitAndFillTabularTaskBasics("aggregation-task", "aggregation title");

    cy.get("select[name='trainingInformation.scheme']").select("decentralized");
    cy.get("select[name='trainingInformation.aggregationStrategy']").select(
      "secure",
    );
    cy.get("select[name='trainingInformation.scheme']").select("federated");
    cy.get("select[name='trainingInformation.aggregationStrategy']").should(
      "have.value",
      "mean",
    );
    cy.get(
      "select[name='trainingInformation.aggregationStrategy'] option[value='secure']",
    ).should("not.exist");
    cy.get("select[name='trainingInformation.aggregationStrategy']").select(
      "byzantine",
    );
    cy.get(
      "input[name='trainingInformation.aggregationParams.clippingRadius']",
    ).type("2.5");
    cy.get("select[name='trainingInformation.scheme']").select("decentralized");
    cy.get("select[name='trainingInformation.aggregationStrategy']").select(
      "secure",
    );
    cy.get(
      "input[name='trainingInformation.aggregationParams.maxShareValue']",
    ).type("250");
    cy.get("select[name='trainingInformation.scheme']").select(
      aggregation.scheme,
    );
    cy.get("select[name='trainingInformation.aggregationStrategy']").select(
      aggregation.aggregationStrategy,
    );
    for (const [key, value] of Object.entries(aggregation.aggregationParams)) {
      cy.get(
        `input[name='trainingInformation.aggregationParams.${key}']`,
      ).clear();
      cy.get(`input[name='trainingInformation.aggregationParams.${key}']`).type(
        String(value),
      );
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
          ...aggregation,
          epochs: 10,
          batchSize: 5,
          roundDuration: 2,
          validationSplit: 0,
          minNbOfParticipants: 2,
          columnsInfo: [
            {
              name: "input",
              categories: [],
              preprocessConfig: {
                missing: { handling: "raise" },
                scaling: "standardization",
              },
            },
            {
              name: "output",
              categories: ["0", "1"],
              preprocessConfig: {
                missing: { handling: "raise" },
                encoding: { method: "one-hot" },
              },
            },
          ],
          outputColumnName: "output",
          tensorBackend: "tfjs",
        },
      });
  });
}

it("does not submit aggregationParams when switching from byzantine to mean", () => {
  visitAndFillTabularTaskBasics(
    "aggregation-reset-task",
    "aggregation reset title",
  );

  cy.get("select[name='trainingInformation.scheme']").select("federated");
  cy.get("select[name='trainingInformation.aggregationStrategy']").select(
    "byzantine",
  );
  cy.get(
    "input[name='trainingInformation.aggregationParams.clippingRadius']",
  ).type("2.5");
  cy.get(
    "input[name='trainingInformation.aggregationParams.maxIterations']",
  ).type("3");
  cy.get("input[name='trainingInformation.aggregationParams.beta']").type(
    "0.8",
  );

  cy.get("select[name='trainingInformation.aggregationStrategy']").select(
    "mean",
  );
  cy.get(
    "input[name='trainingInformation.aggregationParams.clippingRadius']",
  ).should("not.exist");

  fillRemainingTabularFieldsAndSubmit();

  cy.wait("@posted")
    .its("request.body.task.trainingInformation")
    .should("not.have.property", "aggregationParams");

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
        aggregationStrategy: "mean",
        epochs: 10,
        batchSize: 5,
        roundDuration: 2,
        validationSplit: 0,
        minNbOfParticipants: 2,
        columnsInfo: [
          {
            name: "input",
            categories: [],
            preprocessConfig: {
              missing: { handling: "raise" },
              scaling: "standardization",
            },
          },
          {
            name: "output",
            categories: ["0", "1"],
            preprocessConfig: {
              missing: { handling: "raise" },
              encoding: { method: "one-hot" },
            },
          },
        ],
        outputColumnName: "output",
        tensorBackend: "tfjs",
      },
    } satisfies Task<"tabular", "federated">);
});

for (const aggregation of [
  {
    scheme: "federated",
    aggregationStrategy: "byzantine",
    aggregationParams: { clippingRadius: 1.0, maxIterations: 1, beta: 0.9 },
  },
  {
    scheme: "decentralized",
    aggregationStrategy: "secure",
    aggregationParams: { maxShareValue: 100 },
    maxConnectionRetry: 3,
    maxPeerConnectionTime: 60_000,
    maxModelSyncTime: 30_000,
  },
] as const) {
  it(`falls back to default aggregation parameters (${aggregation.aggregationStrategy})`, () => {
    visitAndFillTabularTaskBasics(
      "aggregation-default-task",
      "aggregation default title",
    );

    cy.get("select[name='trainingInformation.scheme']").select(
      aggregation.scheme,
    );
    cy.get("select[name='trainingInformation.aggregationStrategy']").select(
      aggregation.aggregationStrategy,
    );
    for (const key of Object.keys(aggregation.aggregationParams)) {
      cy.get(
        `input[name='trainingInformation.aggregationParams.${key}']`,
      ).should("have.value", "");
    }

    fillRemainingTabularFieldsAndSubmit();

    cy.wait("@posted")
      .its("request.body.task.trainingInformation.aggregationParams")
      .should("deep.equal", aggregation.aggregationParams);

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
          ...aggregation,
          epochs: 10,
          batchSize: 5,
          roundDuration: 2,
          validationSplit: 0,
          minNbOfParticipants: 2,
          columnsInfo: [
            {
              name: "input",
              categories: [],
              preprocessConfig: {
                missing: { handling: "raise" },
                scaling: "standardization",
              },
            },
            {
              name: "output",
              categories: ["0", "1"],
              preprocessConfig: {
                missing: { handling: "raise" },
                encoding: { method: "one-hot" },
              },
            },
          ],
          outputColumnName: "output",
          tensorBackend: "tfjs",
        },
      });
  });
}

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
  cy.contains("button", "Add Column").click();
  cy.get("[role='dialog'] input[placeholder='feature name']").type("input");
  cy.get("[role='dialog']").contains("button", "Save").click();

  cy.contains("button", "Add Column").click();
  cy.get("[role='dialog'] select[aria-label='Type']").select("categorical");
  cy.get("[role='dialog'] input[placeholder='feature name']").type("output");
  cy.get("[role='dialog'] input[aria-label='Category']").eq(0).type("0");
  cy.get("[role='dialog'] input[aria-label='Category']").eq(1).type("1");
  cy.get("[role='dialog']").contains("button", "Save").click();

  cy.get("input[name='trainingInformation.outputColumnName']").type("output");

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
