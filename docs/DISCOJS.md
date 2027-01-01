# `Disco.js` under the hood

This guide goes over how the core logic is structured and what are the main abstractions of Disco.js, implemented in `discojs`.
As described in the [developer guide](../DEV.md), `discojs-node` and `discojs-web` are simple wrappers allowing to use `discojs` code from different platforms and technology, namely, a browser or Node.js.

### Terminology

Many terms are used in DISCO and unfortunately they are not always used in the same ways. Here is an attempt to clarifying and present the main terms and concepts as well as how they relate to each other:

- A `node` is any relevant machine on the network participating in the distributed learning. Nodes refer to both server and client. Note that `node` in `discojs-node` refers to Node.js. Except for the package name, node (in contrast to Node.js) always refers to a network node.
- A `client` or a `user` is a node with local data performing local model updates. In other words, a client refers to any node participating in distributed learning that isn't the server. Note that in Disco.js, a client is represented by multiple abstractions, such as the `Client` and the `Trainer`. Therefore, the `Client` class only implements parts of what everything a `client` does in distributed learning and mostly handles communications with the server or other clients. More specifically, the `Client` class handles communication (creating payloads, websockets, etc.) with peers and the server, while the concept of a distributed learning `client` has to load their local data, train the model, send updates etc.
- `peer` is synonym to `client` or `user` in decentralized learning, in which case the communication is organized in a peer-to-peer network.
- The `server` is the node listening to incoming requests from other nodes. There is a single server in a distributed task (but a server may handle multiple tasks concurrently).
- A `task` refers to the training of one model, whether distributed or not (DISCO also lets one train a model locally). Accordingly, multiple tasks may happen in parallel.

### Federated learning

> [!Tip]
> Some knowledge about distributed learning is necessary to understand Disco.js' implementation. For instance, you can have a look at [this paper](https://arxiv.org/abs/1912.04977), written by the Google researchers that coined the term "Federated Learning", reviewing the advances and open areas of distributed learning at the time of 2019.

For simplicity, we will talk mostly of federated learning. In the relevant cases, we specify how the decentralized scheme differ. The typical scenario of federated learning involves multiple clients and one server. Each client pulls model weights from the server and train the model on their local data. After a few iterations, potentially asynchronously, clients push their new respective weights to the server, which aggregates the weights into a new model after receiving enough updates. The clients then pull the new model weights and start training locally again. In decentralized learning, clients mostly interact with each other but still have communicate with the server, for example to get the list of peers participating in the session.

See here a schema of the main objects in Disco.js:

```mermaid
flowchart LR
    subgraph client_side [Client Side]
        node([User])-->|instantiate|Disco
        Disco-->|attribute|Trainer
        Disco-->|attribute|Client
    end
    Client<-->|communicate|Server

```

The user-facing object of Disco.js is the `Disco` class, which is composed of different classes enabling distributed learning. These classes are the `Trainer` and the `Client`, the former handles training and the latter deals with communication. Since different training and communication schemes are available, the `Client` is abstract and various inheriting classes exist (e.g., `FederatedClient` for federated communication with a central server).

Once you understand how these classes work you will have a good grasp of DISCO. The remaining classes mostly deal with building these objects and making them work together.

> [!Note]
> In order to focus on the essentials, most of the following code snippets will be incomplete with respect to the actual code

## Trainer

The `Trainer` class is instantiated by client nodes and orchestrates local training across collaborative rounds. Its main method is `train`, which yields nested async generators for rounds, epochs, and batches while driving `model.train` on a local dataset.

Rounds run either by epochs (`roundDuration` epochs per round) or by fixed batch budgets (`roundIterations` batches per round) through a unified `#executeRound` lifecycle:

1. Wait for peer/server readiness via `client.onRoundBeginCommunication`.
2. Run local `TrainingHook.onRoundBegin` callbacks and lock the lazy round-start snapshot (priming it first if communication transforms are active).
3. Run optional pre-aggregation validation (`validationMode` `"before"` or `"both"`).
4. Execute local epochs/batches via `model.train`, forwarding local hooks and per-batch `HookContext` into the autograd step.
5. Transform outgoing weights (`CommunicationTransform.onBeforeCommunication`), exchange updates with `client.onRoundEndCommunication`, transform incoming aggregated weights (`CommunicationTransform.onAfterAggregation`), assign `model.weights`, and call `client.finishRound` with the unmodified network weights.
6. Run optional post-aggregation validation (`validationMode` `"after"` or `"both"`), invoke `TrainingHook.onRoundEnd`, and dispose round snapshots in `finally`.

The `stopTraining` method requests a stop after the current round. Continue consuming the active round so it can finish training and exchange weights. No further round begins. Closing the training iterator early ends the active round and releases its snapshot and dataset iterator.

### Collaborative training pipeline (hooks and transforms)

Collaborative training behavior is organized around three orthogonal axes:

1. **Aggregation (`aggregation`)**: combines model updates across participants ([Aggregators](#aggregators)).
2. **Local training (`training`, [`TrainingHook`](../discojs/src/models/model.ts))**: customizes client-side optimization via `onRoundBegin`, `onEpochBegin` / `onEpochEnd`, `onBatchBegin` / `onBatchEnd`, `computeLoss`, and `onRoundEnd`. Inside TF.js models, both `TFJS` and `GPT` share `runTFJSStep` so loss hooks compose identically across modalities. `FedProxHook` (`training.strategy: { name: "fedprox", params: { mu } }`) adds the proximal penalty $\frac{\mu}{2}\|w - w^{(t)}\|^2$ over trainable parameters via `computeLoss`.
3. **Communication transforms (`precommunication`, [`CommunicationTransform`](../discojs/src/training/hooks.ts))**: transforms weights right before sending (`onBeforeCommunication`) and right after receiving aggregated weights (`onAfterAggregation`). `DifferentialPrivacyTransform` (`precommunication.privacy`) implements local differential privacy; see the [privacy guide](./PRIVACY.md).

`createTrainingPipeline(task)` resolves task-configured hooks and transforms from `Task.trainingInformation`. Callers constructing `Disco` or `Trainer` programmatically can also pass custom `{ trainingHooks, communicationTransforms }`; task-derived communication transforms always run last so earlier transforms cannot invalidate differential privacy sensitivity or noise bounds.

#### `HookContext` snapshots and tensor ownership

`HookContext` gives hooks and transforms access to `model`, round/epoch/batch counters, and lazy memoized round-start weight snapshots:

- `ctx.roundStartWeights()` clones `model.weights` at most once per round and is disposed by `Trainer` in `finally`.
- `ctx.roundStartTrainableWeights()` returns a zero-copy `WeightsContainer` view filtered by `model.trainableMask` (excluding non-trainable parameters such as `BatchNormalization` running statistics or frozen layers) so local training and pre-communication transforms share one snapshot without duplicating memory.
- Hooks and transforms **borrow** `roundStartWeights()`, `roundStartTrainableWeights()`, and input `weights` / `aggregatedWeights` containers and must never mutate or dispose them. `CommunicationTransform` methods must either return their input unchanged or allocate fresh tensors; `Trainer` disposes intermediate containers in `try`/`finally`.
- `ctx.getTotalClientRounds()` resolves immediately to `Math.trunc(epochs / roundDuration)` in epoch mode; in fixed-iteration mode (`roundIterations`), the first call scans `dataset.size()` once and caches the count for the rest of the run (used by `DifferentialPrivacyTransform` to divide the privacy budget across rounds), so hooks that never call it avoid scanning the dataset.

## Client

The `Client` class mostly handles sending and receiving weights from the current client to the server (or other peers in decentralized learning). `Client` is an abstract class that requires the methods such as `onRoundBeginCommunication` and `onRoundEndCommunication` to be implemented. Currently, the three classes implementing `Client` are the `FederatedClient`, the `DecentralizedClient` and the `LocalClient`.

In the federated case, the client iteratively trains on its local data, sends the updated weights to the server and waits for the aggregated weights to be sent back. The main aggregation is done by the server. The `DecentralizedClient` communicates directly with its neighbors to exchange the weight updates. The aggregation mechanism is handled locally by each client. Finally the `LocalClient` simply trains on its local data without any communication to other nodes or server.

### Aggregators

The aggregator object is used by every nodes, clients and server. In the federated case, the server leverages an aggregator instance to aggregate the local weight updates it received into new model weights. In decentralized learning, the `Client` stores its peer's local weight updates into the aggregator which in turn aggregates the weights when it received enough updates. While the `FederatedClient` relies on an aggregator, it only receives weight updates from the server and the aggregator simply transmits the new weights to the `Trainer`. In fact, the federated client's aggregator works the same as in the decentralized scheme, but aggregates the updates whenever it receives an update. After aggregation, the `Trainer` pulls the aggregator's latest weights into the model.

There are currently five aggregation strategies, three of them currently used by the webapp. The federated aggregation strategy simply average the weight updates, implemented by the `MeanAggregator`. If `weightBySamples` is set to `true`, it weights each update by the number of samples its node trained on during the round, which the `Trainer` counts and the `Client` sends along with the weights. `SecureAggregator` is used in decentralized learning, and implements secure-multi party computation. The `ByzantineRobustAggregator` implements a robust aggregation strategy by adding centered clipping and per-client momentum.
The `aggregation` field in each `TrainingInformation.networkToSchema` entry defines which strategies that network supports. The CLI and task creation form derive their choices from those fields.
The two others unused aggregators are the `PercentileClippingAggregator` and the `SecureHistoryAggregator`.

## Disco

The `Disco` object is composed of the `Trainer` and `Client` classes along with some other helper classes. Once it's built you can start the magic by calling `disco.trainFully(data)`!

In the federated case, the `Disco` object will instantiate a `Trainer`, a `FederatedClient` and an `Aggregator` depending on the strategy. Users start training with `disco.trainFully(data)`, which can be called for example via a browser UI, the CLI or a Node.js script. In turns, `Disco` calls its `Trainer`'s `train` method. The `Trainer` and the `Client` interact between each rounds, to push local weights and pull aggregated weights from the server.

```mermaid
flowchart LR
    User-->Disco-->|train|Trainer-->|train|state
    subgraph state [Training loop]
    direction BT
    id1{{Training}}-->|onRoundEnd|id2{{Push and fetch weights}}
    id2-->id1
    end
```

Here is the sequence of events between each round:

```mermaid
flowchart RL
    subgraph Disco
        Client-->|4. pull new weights|Trainer
        Trainer-->|1. onRoundEnd|Client
    end
    subgraph Server
        S[(Buffer)]
    end
    Client-.->|2. push local weights|S
    S-.->|3. Pull new weights|Client
```

Once the weights have been pushed, the `Client` proceeds to fetch the latest weights if any.

## Server

Federated learning in DISCO works asynchronously. The server has a buffer which stores client weight updates as they come. Once the buffer size exceeds its `capacity`, the server aggregates all the weights and increments the round by 1.

```mermaid
flowchart LR
    Alice-.->|send weights|S
    Bob-.->|send weights|S
    Stephen-.->|send weights|S
    subgraph Users
        Alice
        Bob
        Stephen
    end
    subgraph Server
        S[(Buffer)]---I{{if buffer.size > capacity}}-->L(aggregate buffer)
    end
```

## Appendix

### Memory

As mentioned in various guides, `discojs` is platform-agnostic and only exposes what endpoints the memory storage should offer. The actual implementation is in `discojs-web` used by the browser UI and implements the memory via IndexedDB, a browser storage. `discojs` also implements a dummy memory, used by the CLI for example, to benchmark performance metrics without saving any models.

### TensorFlow.js memory management

Tensors are **not** garbage collected by JavaScript. When a tensor object becomes unreachable, the JavaScript wrapper is collected but the memory it points to is not: it stays allocated until the tensor is explicitly disposed. Since every TF.js operation returns a _new_ tensor, forgetting to dispose tensors quickly leaks memory, especially in code that runs at every batch, epoch or round.

You can monitor the number of allocated tensors and bytes with `tf.memory()`:

```ts
console.log(tf.memory().numTensors, tf.memory().numBytes);
```

See the [TensorFlow.js documentation](https://www.tensorflow.org/js/guide/tensors_operations#memory) for the API.

#### Leaking intermediate tensors

A common leak comes from chaining operations:

```ts
// Leaks! `weights.square()` allocates a tensor that is never disposed
function squaredNorm(weights: tf.Tensor): tf.Tensor {
  return weights.square().sum();
}
```

Here, `weights.square()` creates an intermediate tensor which is only used as input to `.sum()`. Another common leak is re-assigning a variable in a loop, which loses the reference to the previous tensor:

```ts
let acc = tf.zeros([10]);
for (const t of tensors) acc = acc.add(t); // leaks the previous value of `acc` at every iteration
```

#### `tensor.dispose()` and `tf.dispose`

The most explicit way to free memory is to call `dispose()` on every tensor once it isn't needed anymore. `tf.dispose` accepts a single tensor, an array or an object of tensors (`tf.dispose([a, b, c])`) and ignores non-tensor values.

```ts
let acc = tf.zeros([10]);
for (const t of tensors) {
  const next = acc.add(t);
  acc.dispose();
  acc = next;
}
```

Use `try`/`finally` to make sure tensors are disposed even if an error is thrown in between.

#### `tf.tidy`

`tf.tidy(fn)` runs `fn` and disposes every tensor allocated during its execution, **except** the tensors returned by `fn`. This is usually the simplest way to avoid leaking intermediate tensors:

```ts
function squaredNorm(weights: tf.Tensor): tf.Tensor {
  // the tensor returned by `square()` is disposed, the one returned by `sum()` is kept
  return tf.tidy(() => weights.square().sum());
}
```

How would you fix the previous example with `acc` using `tf.tidy`?

#### Asynchronous computations

`fn` must be **synchronous**: `tf.tidy` throws if `fn` returns a `Promise`. Therefore, never `await` inside `tf.tidy`.

The usual pattern is to wrap the synchronous tensor operations in `tf.tidy`, then `await` outside of it and dispose the resulting tensor manually, for example when reading tensor values with the async `tensor.data()` (prefer it over `dataSync()` which blocks the main thread, freezing the UI in the browser):

```ts
async function frobeniusNorm(weights: tf.Tensor): Promise<number> {
  // synchronous part: intermediate tensors are disposed by tf.tidy
  const squaredTensor = tf.tidy(() => weights.square().sum());
  try {
    // asynchronous part: the tensor has to be disposed manually
    const [squared] = await squaredTensor.data();
    return Math.sqrt(squared);
  } finally {
    squaredTensor.dispose();
  }
}
```

#### Ownership conventions

Every tensor has exactly one **owner**, who is responsible for disposing it. Code that uses a tensor without owning it only **borrows** it: it must not dispose it, and must not use it after the owner may have disposed it.

| Situation                                                                              | Who owns the tensor                                               |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Arguments passed to a function or method                                               | The caller: the callee borrows them and must not dispose them     |
| Tensors returned by a function or method                                               | The caller, who has to dispose them                               |
| Tensors returned by a getter (`model.weights`, `weightsContainer.weights`, `.get(i)`)  | The object: the caller borrows them and must not dispose them     |
| Tensors passed to a constructor or wrapper (`new WeightsContainer(tensors)`)           | The new object, which disposes them in its own `dispose()`        |
| Tensors kept by an object beyond a call (stored in a field, a map, an aggregator, ...) | The object, which must store a `clone()` rather than the argument |
| Tensors emitted in an event (e.g. the aggregator's `"aggregation"` event)              | The listener that consumes them: there must be exactly one        |
| Objects handed over explicitly (e.g. `trainer.releaseModel()`)                         | The caller, the previous owner forgets its reference              |

#### Using memory efficiently

In the browser, a tab can only use a limited amount of memory, and models such as GPT are large. What matters is not only leaks but also **peak memory**, i.e., how many tensors are alive at the same time.

- **`clone()` does not copy data.** A clone shares its buffer with the original, and the buffer is freed once the last tensor referencing it is disposed. Cloning to respect the rules above is therefore cheap.
- **A clone keeps old values alive.** Assigning new values to a variable (e.g. setting `model.weights`) makes it point to a new buffer, while existing clones keep the old one. A snapshot of the model weights thus costs a full copy of the model as soon as the model is updated. Dispose snapshots as soon as they are not needed anymore.
- **Setting weights does not copy them either.** After `model.weights = weights`, the model and `weights` share the same buffers: the caller still owns `weights` and can dispose it right away, without affecting the model.
- **Keep `tf.tidy` scopes short.** `tf.tidy` only disposes intermediate tensors when `fn` returns, so wrapping a whole loop keeps every iteration's intermediates alive until the end. In loops, use one `tf.tidy` per iteration and dispose the accumulator manually:

```ts
let acc = tf.zeros([10]);
for (const t of tensors) {
  const next = tf.tidy(() => acc.add(t.square()));
  acc.dispose();
  acc = next;
}
```
