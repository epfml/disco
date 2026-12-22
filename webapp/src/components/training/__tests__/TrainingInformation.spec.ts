import { createTestingPinia } from "@pinia/testing";
import { EpochLogs, type BatchLogs, type RoundLogs } from "@epfml/discojs";
import { mount } from "@vue/test-utils";
import { List, Map } from "immutable";
import { describe, expect, it, vi } from "vitest";
import { directive as Tippy } from "vue-tippy";
import { defineComponent } from "vue";

import { Line } from "vue-chartjs";

import TrainingInformation from "../TrainingInformation.vue";

const LineStub = defineComponent({
  name: "LineStub",
  props: {
    data: { type: Object, required: true },
    options: { type: Object, required: true },
  },
  template: "<div class='line-chart' />",
});

function mountWithEpoch(
  trainingMetrics: Record<string, number>,
  options?: {
    metrics?: string[];
    validationMetrics?: Record<string, number>;
    hasValidationData?: boolean;
  },
) {
  const epoch = new EpochLogs(
    [{ loss: 0.5, metrics: Map(trainingMetrics), memoryUsage: 0.1 }],
    10,
    options?.validationMetrics !== undefined
      ? { loss: 0.7, metrics: Map(options.validationMetrics) }
      : undefined,
  );
  const rounds = List<RoundLogs>([{ epochs: List([epoch]), participants: 1 }]);

  return mount(TrainingInformation, {
    global: {
      directives: { Tippy },
      plugins: [createTestingPinia({ createSpy: vi.fn, stubActions: false })],
      stubs: { Line: LineStub },
    },
    props: {
      rounds,
      epochsOfRound: List<EpochLogs>(),
      numberOfEpochs: 2,
      batchesOfEpoch: List<BatchLogs>(),
      hasValidationData: options?.hasValidationData ?? false,
      metrics: options?.metrics,
      isTrainingAlone: true,
      isTraining: false,
      nbParticipants: 1,
    },
  });
}

describe("TrainingInformation", () => {
  it("renders multiple regression metrics without percentage scaling", () => {
    const wrapper = mountWithEpoch(
      { mae: 1.25, mse: 2.5 },
      {
        metrics: ["mae", "mse"],
        validationMetrics: { mae: 1.5, mse: 3.0 },
        hasValidationData: true,
      },
    );

    expect(wrapper.text()).toContain("Training Mean Absolute Error (MAE)");
    expect(wrapper.text()).toContain("1.25");
    expect(wrapper.text()).toContain("training MAE");
    expect(wrapper.text()).toContain("Validation Mean Squared Error (MSE)");
    expect(wrapper.text()).toContain("3.00");
    expect(wrapper.text()).not.toContain("% of training");
  });

  it("does not multiply mape by 100", () => {
    const wrapper = mountWithEpoch({ mape: 12.34 }, { metrics: ["mape"] });

    expect(wrapper.text()).toContain("12.34");
    expect(wrapper.text()).toContain("% training MAPE");
  });

  it("allows negative values on the cosine proximity chart axis", () => {
    const wrapper = mountWithEpoch({ cosine: -0.75 }, { metrics: ["cosine"] });

    const charts = wrapper.findAllComponents(Line);
    expect(charts).toHaveLength(2);
    const yScale = (
      charts[1].props("options") as { scales: { y: { min?: number } } }
    ).scales.y;
    expect(yScale.min).toBeUndefined();
    expect(wrapper.text()).toContain("-0.75");
  });

  it("renders only loss cards when metrics is empty", () => {
    const wrapper = mountWithEpoch({}, { metrics: [] });

    expect(wrapper.findAllComponents(Line)).toHaveLength(1);
    expect(wrapper.text()).toContain("Training Loss of the Model");
  });

  it("infers metrics from logs for legacy tasks without configured metrics", () => {
    const wrapper = mountWithEpoch({ accuracy: 0.75 });

    expect(wrapper.text()).toContain("Training Accuracy of the Model");
    expect(wrapper.text()).toContain("75.00");
    expect(wrapper.text()).toContain("% of training accuracy");
  });

  it("displays N/A for NaN metric values", () => {
    const wrapper = mountWithEpoch(
      { accuracy: Number.NaN },
      { metrics: ["accuracy"] },
    );

    expect(wrapper.text()).toContain("N/A");
    expect(wrapper.text()).not.toContain("NaN");
  });
});
