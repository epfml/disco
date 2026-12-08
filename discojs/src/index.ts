export {
  modelEncode,
  modelDecode,
  weightsEncode,
  weightsDecode,
  serializeTaskToJSON,
  deserializeTaskFromJSON,
  isEncoded,
} from "./serialization/index.js";
export type { Encoded } from "./serialization/index.js";

export {
  MeanAggregator,
  SecureAggregator,
  getAggregator,
  getFederatedServerAggregator,
} from "./aggregator/index.js";
export type { Aggregator } from "./aggregator/index.js";

export {
  LocalClient,
  getClient,
  DecentralizedClient,
  FederatedClient,
  mtype,
  federatedMessages,
  decentralizedMessages,
  roundMetadataSchema,
} from "./client/index.js";
export type { Client, NodeID, RoundStats } from "./client/index.js";

export { WeightsContainer, avg } from "./weights/index.js";

export { Disco } from "./training/index.js";
export type {
  RoundLogs,
  RoundStatus,
  SummaryLogs,
  HookContext,
  TrainingHook,
  CommunicationTransform,
} from "./training/index.js";

export { Validator } from "./validator.js";

export type {
  ModelCard,
  ModelCardInfo,
  BatchLogs,
  HellaSwagDataset,
  GenerationConfig,
} from "./models/index.js";

export {
  Model,
  EpochLogs,
  Tokenizer,
  fetchModels,
  GPT,
  TFJS,
  ONNXModel,
  HELLASWAG_URL,
  evaluate_hellaswag,
  DefaultGenerationConfig,
} from "./models/index.js";
export type {
  ValidationMetrics,
  ModelMetadata,
  TrainOptions,
  GPTConfig,
  HellaSwagExample,
  GoldfishLossConfig,
} from "./models/index.js";

export { EventEmitter } from "./utils/event_emitter.js";

export { Dataset, Image } from "./dataset/index.js";
export type { Text, Tabular } from "./dataset/index.js";

export { split, gather } from "./utils/async_iterator.js";

export {
  Task,
  TrainingInformation,
  aggregationStrategiesFor,
  parseAggregationConfig,
  trainingStrategySchema,
  TRAINING_STRATEGIES,
  pushTask,
  fetchTasks,
} from "./task/index.js";
export type {
  TaskProvider,
  AggregationConfig,
  AggregationStrategy,
  TrainingStrategyConfig,
  TrainingStrategyName,
} from "./task/index.js";

export type { DataType, Network, DataFormat } from "./types/index.js";
export { dataTypeValues, isDataType } from "./types/index.js";

export { extractColumn, isMissingValue } from "./processing/index.js";

// eslint-disable-next-line no-restricted-syntax -- namespace re-export acceptable here
export * as defaultTasks from "./default_tasks/index.js";
export { cards as defaultModels } from "./models/index.js";
export { ClientCrashError, ClientDisconnectedError } from "./errors.js";

export { Peer } from "./client/decentralized/peer.js";
export type {
  PeerFactory,
  PeerTransport,
  PeerEvents,
  SignalData,
} from "./client/decentralized/peer.js";
