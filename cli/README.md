# DISCO Command Line Interface

The CLI lets one use DISCO in standalone manner (i.e. without running a server or browser backend manually). The CLI allows to conveniently simulate multiple clients and log metrics such as the training and validation accuracy of each client. Integration of DISCO into other apps can follow the same principles (no browser needed). Currently, the CLI only support running federated tasks. Since the CLI relies on Node.js, it uses DISCO through `discojs-node`.

For example, the following command trains a model on CIFAR10, using 4 federated clients for 15 epochs with a round duration of 5 epochs (see [DISCOJS.md](../docs/DISCOJS.md#rounds) for more information on rounds)

> [!NOTE]
> Make sure you first ran `./datasets/populate` (from the root folder) to download training data.

```
# From the root folder
pnpm -F cli start --testID test1 --task cifar10 --numberOfUsers 4 --epochs 15 --roundDuration 5
# Or from the cli folder directly
pnpm start --testID test1 --task cifar10 --numberOfUsers 4 --epochs 15 --roundDuration 5
```

or using the shorter alias notation:

```
pnpm -F cli start -i test1 -t cifar10 -u 4 -e 15 -r 5
```

You can find all the command arguments with:

```
pnpm -F cli start --help # or -h
```

## Command arguments

Based on the task specification, we can adjust the command arguments. Available arguments are listed below.
Non-mandatory fields will automatically use values from the task specification.

### Test specification arguments

- `testID`: (mandatory) arbitrary test ID defined by the user for the test run
- `task`: predefined task, `lus_covid` by default (adding a new task is described [below](#adding-new-tasks)). Not given when [joining a private task](#joining-a-private-task)
- `numberOfUsers`: number of users participating in the learning round
- `host`: URL of the server to connect to, defaults to `http://localhost:8080`
- `outputPath`: path to save logs and models, defaults to `./<testID>`
- `saveLogs`: whether to save the logs of the test run
- `saveModel`: whether to save the trained model to disk
- `saveCheckpoints`: whether to save each client model after every completed round/aggregation

### Dataset arguments

- `datasetPath`: path to the training dataset, needed to join a private task
- `validationDatasetPath`: path to a separate validation dataset shared by all clients, takes precedence over `validationSplit`

### Learning hyperparameters

- `epochs`: total number of training epochs
- `roundDuration`: number of epochs per round, ignored if `roundIterations` is set.
- `roundIterations`: number of iterations per round, takes precedence over `roundDuration`
- `batchSize`: batch size
- `validationSplit`: fraction of each client's training data used for validation, ignored when `validationDatasetPath` is set; 0 disables split-based validation
- `validationFrequency`: how often to validate. Validate the first aggregation round and every N rounds after it; defaults to every round, 0 disables validation metrics
- `validationMode`: when to run the validation: `before` model aggregation (default), `after`, or `both`
- `learningRate`: override the learning rate (GPT text tasks only)

### Goldfish loss parameters (GPT text tasks only)

- `goldfishLoss`: train with the [goldfish loss](https://arxiv.org/abs/2406.10209), which drops a subset of target tokens from the loss to mitigate memorization
- `goldfishK`: drop modulus k, a target token is dropped if hash(context) mod k == 0
- `goldfishH`: localized hash context length
- `goldfishPadTokenId`: (optional) padding token id to exclude from the goldfish loss denominator

### Aggregator parameters

- `aggregator`: aggregator specification (`mean`, `byzantine`, `secure`)
- `aggregatorParams`: (optional) aggregator hyperparameters as comma-separated `key=value` pairs (e.g. `clippingRadius=1.0,beta=0.8` or `maxShareValue=100`):
  - `mean`: takes no parameters
  - `byzantine`: `clippingRadius` (number > 0, default `1.0`), `maxIterations` (int > 0, default `1`), `beta` (number in `[0, 1]`, default `0.9`)
  - `secure`: `maxShareValue` (int > 0, default `100`, decentralized only)

### Differential Privacy parameters

- `epsilon`, `delta`, `dpDefaultClippingRadius`: (optional, for testing with differential privacy) differential privacy hyperparameters

## Joining a private task

To join a private task, set `DISCO_PRIVATE_LINK` to the link its creator shared, and `datasetPath` to your data:

```bash
DISCO_PRIVATE_LINK='https://<webapp>/<taskID>#token=…' pnpm start --testID private --host https://<server> --datasetPath <path>
```

The CLI fetches the task from `host` with the link's token, which it also sends to download the model and join the training. The task's data type tells how to read `datasetPath`, which is split between the `numberOfUsers` users:

- tabular: a CSV file with the task's input and output columns
- text: a text file
- image: either a directory with one folder of images per label, named after the label, or a CSV file with `filename` and `label` columns, as in the webapp. The CSV's filenames have no extension, and the images are next to the CSV. Labels must be among the task's. The images are shuffled, as nothing else shuffles them during training

The link is an environment variable rather than an argument because other users of the machine can see the process list. The token is not printed or saved in the logs, and the CLI only sends it over HTTPS, except to `localhost`.

## Adding new tasks

The CLI can be used on several pre-defined tasks: `cifar10`, `lus_covid`, `mnist`, `simple_face`, `tinder_dog`, `titanic` and `goldfish` (GPT-2 fine-tuning). In order
to understand how to add a new task have a look at [TASK.md](../docs/TASK.md).

Once a new task has been defined in `discojs`, it can be loaded in [data.ts](./src/data.ts) as it is already implemented for current tasks. There are currently [multiple classes](../discojs-node/src/loaders) you can use to load data using Node.js and preprocess data: loadImagesInDir, loadCSV and loadText.
Once a function to load data has been added, make sure to extend `getTaskData` in `data.ts`, which matches each task with it respective with data loading function.

The last thing to add is to add the task as a CLI argument in [args.ts](./src/args.ts) to the `supportedTasks` Map.
You should now be able to run your task as follows:

```
pnpm -F cli start --task your_task --numberOfUsers 4 --epochs 15 --roundDuration 5
```

## Benchmarking GPT-TF.js

The CLI also allows benchmarking the time and memory requirements of the gpt-tfjs implementation in DISCO. The last benchmark has been reported in [this PR](https://github.com/epfml/disco/pull/659).

In a few words, gpt-tfjs is 3 times slower than python during training; the memory requirements are the bottleneck: training gpt2 with batch size 8 and context length 256 requires 12GB, while gpt-nano (2.5M parameters) with batch size 8 and a context length of 2048 already requires 10GB. Choosing a batch size of 8 and context length of 512 on gpt-nano are sensible values. See the [PR description](https://github.com/epfml/disco/pull/659) for more details.

CLI options can be listed with `pnpm -F cli run benchmark_gpt -h`.

To benchmark model training, you can run `pnpm -F cli run benchmark_gpt --modelType gpt-nano --contextLength 128 --batchSize 8`.

For inference run `pnpm -F cli run benchmark_gpt --inference --modelPath <path to trained model json file>`. You can use the `docs/example/wikitext` example script to train a model. The model needs to be trained on the wikitext default task to ensure that model parameters such as vocab size, tokenizer, max sequence length are the same between training and inference.

## Evaluating GPT Models on HellaSwag

The CLI includes a script to evaluate GPT models on the [HellaSwag](https://rowanzellers.com/hellaswag/) dataset, a common benchmark for evaluating commonsense reasoning in language models.

To run the evaluation: `pnpm -F cli run hellaswag_gpt`

The script benchmarks the following models:

- A TensorFlow.js implementation of GPT (`gpt-tfjs`)
- A pre-trained ONNX model (`Xenova/gpt2`)

Both models are evaluated using a shared tokenizer (`Xenova/gpt2`), and the script reports:

- Accuracy (proportion of correct multiple-choice predictions)
- Total evaluation time (in seconds)

### Output

Results are printed to the console and saved to a log file: `../datasets/logFile_hellaswag.txt`

This allows for a direct comparison between the inference performance and accuracy of the two architectures.

The TFJS implementation is generally slower and more memory-intensive than ONNX, but offers compatibility with browser-based environments and custom training workflows. See the [Benchmarking GPT-TF.js](#benchmarking-gpt-tfjs) section for more details on performance tradeoffs.

## Training GPT-2 on Hellaswag with Goldfish loss

```bash
pnpm --filter server start

DEBUG=* pnpm --filter cli start --task goldfish \
  -d ../datasets/trainAnswersPHIx10.txt \
  -V ../datasets/val_medFullAnswers100.txt \
  --learningRate 0.0001 \
  --testID arbitrary_task_id \
  --numberOfUsers 2 --goldfishLoss true --epochs 1 \
  --roundIterations 15 \ # aggregate every 15 batches
  --validationSplit 0 \ # 0 because we specified a val dataset path
  --validationMode both \ # evaluate before and after aggreation
  --saveCheckpoints true --saveLogs true --saveModel true \
  -o ./logs/goldfish_training
```

### Evaluating a fine-tuned model

```bash
pnpm -F cli run eval_finetuned_gpt2 --modelPath path/to/model.json --testPath ../datasets/test_medFullAnswers.txt --maxSamples 100
```

### Measuring the memorization of a fine-tuned model

```bash
pnpm -F cli measure_memorization_gpt2 --modelPath path/to/model.json --dataPath ../datasets/PHI_filtered_final.txt
```
