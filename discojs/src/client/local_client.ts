import type { WeightsContainer } from "#weights/index";
import { Client } from "#client/client";

/**
 * A LocalClient represents a Disco user training only on their local data without collaborating
 * with anyone. Thus LocalClient doesn't do anything during communication
 */
export class LocalClient extends Client<"local"> {
  override onRoundBeginCommunication(): Promise<void> {
    return Promise.resolve();
  }
  // Return clones so the trainer can dispose the communication result without
  // disposing weights it still uses.
  override onRoundEndCommunication(
    weights: WeightsContainer,
  ): Promise<WeightsContainer> {
    return Promise.resolve(weights.clone());
  }

  override finishRound(_weights: WeightsContainer): void {}
}
