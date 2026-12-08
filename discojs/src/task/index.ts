export { Task } from "./task.js";
export type { TaskProvider } from "./task_provider.js";
export {
  TrainingInformation,
  aggregationConfigSchema,
  federatedAggregationConfigSchema,
  parseAggregationConfig,
  AGGREGATION_STRATEGIES_BY_SCHEME,
} from "./training_information.js";
export type {
  AggregationConfig,
  AggregationStrategy,
} from "./training_information.js";

export { pushTask, fetchTasks } from "./task_handler.js";
