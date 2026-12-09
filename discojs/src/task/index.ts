export { Task } from "./task.js";
export type { TaskProvider } from "./task_provider.js";
export {
  TrainingInformation,
  aggregationConfigSchema,
  parseAggregationConfig,
  isWeightedBySamples,
  FEDERATED_AGGREGATION_STRATEGIES,
  DECENTRALIZED_AGGREGATION_STRATEGIES,
} from "./training_information.js";
export type {
  AggregationConfig,
  AggregationStrategy,
} from "./training_information.js";

export { pushTask, fetchTasks } from "./task_handler.js";
