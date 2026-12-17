import * as tf from "@tensorflow/tfjs";

import type { HookContext, TrainingHook } from "#training/hooks";
import type { DataType } from "#types/index";

/**
 * Local training hook implementing the FedProx proximal regularization term
 * `(mu / 2) * ||w - w^(t)||^2` over trainable model parameters.
 */
export class FedProxHook<D extends DataType = DataType>
  implements TrainingHook<D>
{
  readonly #mu: number;

  /**
   * @param mu Positive proximal term coefficient (defaults to 0.01).
   */
  constructor(mu = 0.01) {
    if (!Number.isFinite(mu) || mu <= 0) {
      throw new Error(`FedProx mu must be a positive finite number, got ${mu}`);
    }
    this.#mu = mu;
  }

  /** Proximal term coefficient. */
  get mu(): number {
    return this.#mu;
  }

  onRoundBegin(ctx: HookContext<D>): void {
    // Prime the shared lazy round-start snapshot before Trainer locks it.
    ctx.roundStartTrainableWeights();
  }

  computeLoss(baseLoss: tf.Scalar, ctx: HookContext<D>): tf.Scalar {
    const currentWeights = ctx.model.trainableWeights.weights;
    const referenceWeights = ctx.roundStartTrainableWeights().weights;

    if (currentWeights.length !== referenceWeights.length) {
      throw new Error(
        `FedProx weight count mismatch: expected ${referenceWeights.length}, got ${currentWeights.length}`,
      );
    }

    if (currentWeights.length === 0) return baseLoss;

    return tf.tidy(() => {
      // Scope each layer's diff/square inside its own tidy to avoid keeping all
      // full-sized squared tensors alive simultaneously on large models.
      const terms: tf.Scalar[] = [];
      for (let i = 0; i < currentWeights.length; i++) {
        terms.push(
          tf.tidy(() =>
            currentWeights[i]
              .sub(referenceWeights[i])
              .square()
              .sum()
              .asScalar(),
          ),
        );
      }
      const squaredNormSum = (
        terms.length === 1 ? terms[0] : tf.addN(terms)
      ).asScalar();
      return baseLoss.add(squaredNormSum.mul(this.#mu / 2)).asScalar();
    });
  }
}
