import createDebug from "debug";
import { List } from "immutable";

import * as privacy from "#root/privacy";
import type { Task } from "#task/index";
import type { DataType } from "#types/index";
import type { WeightsContainer } from "#weights/index";
import type { CommunicationTransform, HookContext } from "#training/hooks";
import type { WeightNormHistory } from "#training/types";

const debug = createDebug("discojs:training:dp");

type PrivacyConfig = NonNullable<
  NonNullable<
    Task<
      DataType,
      "decentralized" | "federated"
    >["trainingInformation"]["precommunication"]
  >["privacy"]
>;

function appendWeightHistory(
  weightNormHistory: WeightNormHistory,
  norms: number[],
): WeightNormHistory {
  return norms.reduce((hist, norm, i) => {
    const arr = hist.get(i, List<number>());
    return hist.set(i, arr.push(norm));
  }, weightNormHistory);
}

/**
 * Adaptive Local Differential Privacy (ALDP-FL) pre-communication transform.
 * Clips each layer's local round update using a moving-average norm window and
 * adds Gaussian noise calibrated to the conservative per-round privacy budget.
 */
export class DifferentialPrivacyTransform<D extends DataType = DataType>
  implements CommunicationTransform<D>
{
  /** Needs total client rounds to amortize the privacy budget across rounds. */
  readonly needsTotalClientRounds = true;
  readonly #config: PrivacyConfig;
  #weightNormHistory: WeightNormHistory = List();

  /** Creates a differential privacy transform from the task's privacy config. */
  constructor(config: PrivacyConfig) {
    this.#config = config;
  }

  /**
   * Perturbs the local update (`weights - roundStartWeights`) with clipped Gaussian
   * noise without mutating or disposing `weights`.
   */
  async onBeforeCommunication(
    weights: WeightsContainer,
    ctx: HookContext<D>,
  ): Promise<WeightsContainer> {
    const previousRoundWeights = ctx.roundStartWeights();
    const totalRound = ctx.totalClientRounds;
    if (!Number.isFinite(totalRound) || totalRound < 1)
      throw new Error(
        `totalClientRounds must be a finite number >= 1, got ${totalRound}`,
      );

    // Divide privacy budget across all rounds (conservative composition).
    const delta = this.#config.delta / totalRound;
    const epsilon = this.#config.epsilon / totalRound;

    const roundUpdate = weights.sub(previousRoundWeights);
    try {
      const updateNorm = await Promise.all(
        roundUpdate.weights.map(privacy.frobeniusNorm),
      );
      this.#weightNormHistory = appendWeightHistory(
        this.#weightNormHistory,
        updateNorm,
      );

      const dpClippingRadius = privacy.getClippingRadius(
        this.#weightNormHistory,
        this.#config.clippingRadius,
      );

      const sigmas = dpClippingRadius.map(
        (r) => (2 * r * Math.sqrt(2 * Math.log(1.25 / delta))) / epsilon,
      );
      debug("DP applied: %O", {
        totalRound,
        epsilon,
        delta,
        radiusMin: Math.min(...dpClippingRadius),
        radiusMax: Math.max(...dpClippingRadius),
        sigmaMin: Math.min(...sigmas),
        sigmaMax: Math.max(...sigmas),
      });

      const noisyProgress = await privacy.addOptimalNoise(
        roundUpdate,
        epsilon,
        delta,
        dpClippingRadius,
      );
      try {
        return previousRoundWeights.add(noisyProgress);
      } finally {
        noisyProgress.dispose();
      }
    } finally {
      roundUpdate.dispose();
    }
  }
}
