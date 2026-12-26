import type { Task } from "#task/index";
import type { DataType, Network } from "#types/index";
import { DifferentialPrivacyTransform } from "#training/differential_privacy_transform";
import type {
  CommunicationTransform,
  TrainingHook,
  TrainingPipeline,
} from "#training/hooks";

/**
 * Instantiates the default training hooks and communication transforms configured
 * on a task definition.
 */
export function createTrainingPipeline<D extends DataType, N extends Network>(
  task: Task<D, N>,
): TrainingPipeline<D> {
  const trainingHooks: TrainingHook<D>[] = [];
  const communicationTransforms: CommunicationTransform<D>[] = [];

  if (
    "precommunication" in task.trainingInformation &&
    task.trainingInformation.precommunication?.privacy !== undefined
  ) {
    communicationTransforms.push(
      new DifferentialPrivacyTransform<D>(
        task.trainingInformation.precommunication.privacy,
      ),
    );
  }

  return { trainingHooks, communicationTransforms };
}
