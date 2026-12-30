# Experiment Runner & Log Visualization

This folder contains two Python scripts for running experiments with different configurations and visualizing their results.

## Environment Setup

We recommend using Python virtual environment to manage dependencies.

1. Create a virtual environment

```bash
python3 -m venv .venv
```

2. Activate the virtual environment

```bash
# Linux / macOS
source .venv/bin/activate
```

3. Install the required libraries from requirements.txt

```bash
pip install -r requirements.txt
```

Once completed, you are ready to run the scripts.

## Key Components

### `run_experiments.py`

This script executes experiments based on a JSON configuration file.

- Reads experiment setting from a JSON file
- Runs cli test commands for each experiment configuration
- Default configuration file: `./experiments/basic_tests.json`

**Usage:**

```bash
python3 run_experiments.py <suite.json> [--jobs N] [--retries N] [--timeout MINUTES] [--seeds S ...]
```

### `visualize_logs.py`

This script visualizes experiment logs using `pandas` and `matplotlib`.

**Input:**

- A directory containing log files from a single experiment (typically contains multiple JSON files from different clients)

**Generated Outputs:**
The script produces the following plots in the same directory

1. Training loss (all clients)
2. Training accuracy (all clients)
3. Validation loss (all clients)
4. Validation accuracy (all clients)
5. Combined dashboard (plots 1--4)
6. Average validation loss across clients
7. Average validation accuracy across clients

**Usage:**

```bash
python3 visualize_logs.py <logs_directory>
```

### `analyse_run.ipynb`

Notebook analysing one run folder of the CLI: set `RUN` in its first code cell and run all cells.
It works with every configuration of the CLI: only the client logs (`--saveLogs`) are required, and each section analyses an optional output when the run has it (validation of the local and global models for each `--validationMode`, test set with `--testDatasetPath`, client updates with `--saveRoundModels`, sample and class counts with prepared partitions), or says which flag it needs.
Interrupted runs are read from the logs streamed during the training. The loading is in `runs.py`.

### `early-stopping/analyse_es.ipynb`

Notebook replaying early-stopping rules on one run trained for all its rounds: validation-based patience (loss and accuracy of the global model, raw or smoothed) and FLrce (share of client pairs whose updates conflict).
It shows where each rule stops against the test accuracy, and how the stop depends on the patience and on the conflict threshold.
The run needs `--validationMode both`, `--testDatasetPath` and `--saveRoundModels`. The rules are in `early-stopping/early_stopping.py`.

### `early-stopping/analyse_es_experiment.ipynb`

Notebook replaying the same rules on every run of an experiment folder (set `EXPERIMENT`), one row per run: where each rule stops against the test accuracy of each run, and which patience or conflict threshold works for every run.
Runs without the outputs above are skipped, and so are those left out of the analysis: the (dataset, heterogeneity level) pairs of `REMOVE_COMBINATIONS` (covertype on H2, whose training is not stable) and the run folders of `REMOVE_RUN` (a run whose test accuracy drops drastically in its last few rounds). Their results stay in the folder.
The runs are loaded in parallel. The first load of a run reads its round models (16 minutes for the 240 runs of `es_grid_final`, 380 GB, then 1 minute) and writes its conflict rates to `conflict_rate.json` in the folder of the run. The next loads, of both notebooks, read that file instead: delete it to compute the conflict rates again.

### `early-stopping/pick_lr.py`

Picks the learning rate of each task and heterogeneity level from a learning-rate sweep: `python pick_lr.py [experiment]` (default `es_lr_r75`, the sweep of `experiments/es_lr_r75.json`: H0, 75 rounds, seeds 0, 1 and 2; `es_lr_H1_r100` and `es_lr_H2_r125` are the sweeps of H1 and H2, with their rounds in the benchmark; `es_lr_H3_r100` is the sweep of H3, the quantity skew, over 100 rounds).
A run scores the best smoothed validation accuracy of the global model over the rounds (the test set is never used), and a learning rate scores the mean over its seeds.
Learning rates within `--tolerance` (default 1 point) of the best are tied. Among them, those that plateau are kept: the smoothed accuracy first comes within the tolerance of its peak at least `--patience` rounds (default 15) before the last, so that the patience rules up to that patience can fire: `analyse_es_experiment.ipynb` replays patiences up to 39. The smallest is picked.
A pick is flagged when no tied learning rate plateaus (the smallest tied one is then picked: the rounds are too few) and when it is at the edge of the grid.
`--out picked.json` writes the picked learning rate of each task and level.

### `experiment/` Directory

This directory contains JSON files defining experiment configurations

```
{
    "name": "Optional description of the test suite",
    "defaults": {
        "batchSize": 32
    },
    "experiments": [
        {
            "testID": "mnist_dec_byz_cnn3_p3_d600_e50_r2",
            "task": "mnist",
            "numberOfUsers": 3,
            "batchSize": 32,
            "aggregator": "byzantine",
            "aggregatorParams": {
                "clippingRadius": 1,
                "maxIterations": 1,
                "beta": 0.9
            }
        }
    ]
}
```

Field Descriptions

- `name` (optional): Description of the test suite
- `seeds` (optional): List of seeds, each experiment is run once per seed (see below)
- `defaults` (optional): Default parameters applied to all experiments
- `experiments`: List of experiment configurations
  - `testID` (required): Unique identifier for the experiment
  - `task` (required): Task name to run
  - Other fields: Training parameters

**Seeds**

A suite with `"seeds": [0, 1, 2]` runs each of its experiments once per seed, to measure how stable the results are.
For each seed, the runner:

- sets `seed`, which initializes the model of the experiment tasks
- replaces `{seed}` in the text fields, so that `"datasetPath": "../datasets/ES-benchmark/cifar10/partitions/seed_{seed}/H0"` trains on the partition of that seed
- adds `_s<seed>` to the `testID`: the results are in `results/<suite>/<testID>_s<seed>`, one folder per run

`--seeds 1 2` runs these seeds instead of the suite's, and also works on a suite without `seeds`. The partitions of each seed are written by
`python datasets/ES-benchmark/prepare_datasets.py --seeds 0 1 2`; the test sets are the same for every seed.
See `experiments/es_grid_final.json`, the final grid of the ES benchmark: every task on H0 to H3 over the seeds 0 to 9 (240 runs), whose partitions are written with `--seeds 0 1 2 3 4 5 6 7 8 9`.

**Important Notes**

1. **Training scheme (federated, decentralized)** cannot be adjusted in this JSON file. Since training schemes are bound to task objects, we must create the task separately, import it in `args.ts`, and specify the task name in test suite JSON to run the experiments with the intended training scheme.
2. `minNbOfParticipants` cannot be adjusted in test suite JSON file. Similar to training scheme, this must be specified during task creation.
3. The experiment tasks (`cli/src/experiment_tasks.ts`) weight each client's contribution by its number of training samples (FedAvg). With clients of the same size it is the plain mean. `"aggregatorParams": { "weightBySamples": false }` in a suite gives every client the same weight.
