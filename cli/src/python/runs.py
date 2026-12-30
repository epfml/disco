"""
Load the outputs of a CLI run (cli/src/cli.ts).
Only the client logs are required, every other output depends on the CLI flags
"""

import csv
import json
import re
from collections import Counter
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

import numpy as np
import pandas as pd

CLI = Path(__file__).resolve().parents[2]  # the cli/ folder, where the paths of the CLI arguments start


@dataclass
class Run:
    folder: Path
    args: dict  # CLI arguments, {} if the client<i>_local_log.json are missing (run interrupted)
    task: dict  # training information of the task, after the CLI arguments ({} as args)
    logs: pd.DataFrame  # clients' SummaryLogs, one row per client and epoch (per round with --roundIterations)
    complete: bool  # whether every client wrote its client<i>_local_log.json, at the end of its training
    test: pd.DataFrame | None  # loss and accuracy of the global model after each round, indexed by round
    # With prepared partitions (client_<i>/train.csv and val.csv)
    sizes: pd.DataFrame | None  # n_train and n_val of each client
    train_counts: pd.DataFrame | None  # samples of each class per client in its training set (clients x classes)
    val_counts: pd.DataFrame | None  # same, validation set
    test_counts: pd.Series | None  # samples of each class in the test set (--testDatasetPath)
    cli_log: str | None  # output of the CLI, written by run_experiments.py

    @property
    def class_counts(self) -> pd.DataFrame | None:
        """Samples of each class per client, training and validation"""
        return None if self.train_counts is None else self.train_counts + self.val_counts

    @property
    def n_classes(self) -> int | None:
        """Classes of the task: its label list, or else the labels seen in the partitions and the test set"""
        if self.task.get("LABEL_LIST"):
            return len(self.task["LABEL_LIST"])
        seen = set()
        for counts in (self.train_counts, self.val_counts):
            if counts is not None:
                seen |= set(counts.columns[counts.sum() > 0])
        if self.test_counts is not None:
            seen |= set(self.test_counts.index)
        return len(seen) or None

    @property
    def n_clients(self) -> int:
        return int(self.logs["user_index"].nunique())

    @property
    def rounds(self) -> int:
        return int(self.logs["round"].max()) + 1

    @property
    def scheme(self) -> str | None:
        return self.task.get("scheme")

    @property
    def aggregation(self) -> str | None:
        """Aggregation strategy, with its parameters if any. Runs from before `aggregation` have only `aggregationStrategy`"""
        config = self.task.get("aggregation")
        if config is None:
            return self.task.get("aggregationStrategy")
        params = ", ".join(f"{k}={json.dumps(v)}" for k, v in (config.get("params") or {}).items())
        return config["strategy"] + (f" ({params})" if params else "")

    # Round models (--saveRoundModels), float32 arrays in round_models/:
    # global_init: initial model, global_<r>: global model after the aggregation of round r (seen by client 0),
    # client<i>_<r>: model of client i after its local training of round r, before aggregation
    @property
    def parameters(self) -> int | None:
        """Number of parameters of the model, None without round models"""
        init = self.folder / "round_models" / "global_init.bin"
        return init.stat().st_size // 4 if init.exists() else None

    def _round_model(self, name: str) -> np.ndarray:
        return np.fromfile(self.folder / "round_models" / f"{name}.bin", np.float32)

    @cached_property
    def client_models(self) -> np.ndarray:
        """(rounds, clients, parameters): client_models[r, i] is client i after its local training of round r"""
        return np.stack([[self._round_model(f"client{i}_{r}") for i in range(self.n_clients)] for r in range(self.rounds)])

    @cached_property
    def global_models(self) -> np.ndarray:
        """(rounds + 1, parameters): global model round r starts from (0: initial model, r + 1: after the aggregation of round r)"""
        return np.stack([self._round_model("global_init")] + [self._round_model(f"global_{r}") for r in range(self.rounds)])

    def round_models(self, r: int) -> tuple[np.ndarray, np.ndarray]:
        """Models of round r alone: the global model it starts from (parameters) and the clients after their local training
        (clients, parameters). To go round by round: client_models holds every round in memory, gigabytes on the large models"""
        start = self._round_model("global_init" if r == 0 else f"global_{r - 1}")
        return start, np.stack([self._round_model(f"client{i}_{r}") for i in range(self.n_clients)])


def read_labels(csv_path: Path, column: str) -> list[str]:
    with open(csv_path, newline="") as f:
        return [row[column] for row in csv.DictReader(f)]


def read_client_logs(folder: Path) -> tuple[pd.DataFrame, dict, dict, bool]:
    """
    Logs of all clients, from client<i>_local_log.json written at the end of the training,
    or from the client<i>_local_log.jsonl streamed during the training if the run was interrupted
    """
    index = lambda p: int(re.match(r"client(\d+)_", p.name).group(1))
    final = {index(p): p for p in folder.glob("client*_local_log.json")}
    streams = {index(p): p for p in folder.glob("client*_local_log.jsonl")}
    clients = sorted(final.keys() | streams.keys())
    if not clients:
        raise FileNotFoundError(f"no client logs in {folder}: the run needs --saveLogs")

    frames, args, task = [], {}, {}
    for i in clients:
        if i in final:
            content = json.loads(final[i].read_text())
            args, task = args or content["args"], task or content["task"]["trainingInformation"]
            df = pd.DataFrame(content["logs"])
        elif streams[i].stat().st_size > 0:
            df = pd.read_json(streams[i], lines=True)
        else:
            continue  # the client has not finished a round
        frames.append(df.assign(user_index=i, step=range(len(df))))
    if not frames:
        raise ValueError(f"the clients of {folder} have not finished a round, there are no logs to analyse")
    logs = pd.concat(frames, ignore_index=True)
    # optional metrics absent from every log (e.g. validation) are missing columns: make them NaN columns
    for column in [
        "roundValidationLoss", "roundValidationAccuracy", "validationLoss", "validationAccuracy",
        "postAggregationValidationLoss", "postAggregationValidationAccuracy",
    ]:
        if column not in logs:
            logs[column] = np.nan
    return logs, args, task, len(final) == len(clients)


def load_run(folder) -> Run:
    folder = Path(folder)
    logs, args, task, complete = read_client_logs(folder)
    n_clients = int(logs["user_index"].nunique())

    test = None
    if (folder / "test_log.jsonl").exists() and (folder / "test_log.jsonl").stat().st_size > 0:
        test = pd.read_json(folder / "test_log.jsonl", lines=True).set_index("round")

    column = task.get("outputColumn", "label")  # tabular tasks name their label column
    sizes = train_counts = val_counts = None
    partitions = CLI / args["datasetPath"] if args.get("datasetPath") else None
    if partitions is not None and (partitions / "client_0" / "train.csv").exists():
        labels = {
            (i, split): read_labels(partitions / f"client_{i}" / f"{split}.csv", column)
            for i in range(n_clients)
            for split in ("train", "val")
        }
        sizes = pd.DataFrame({f"n_{split}": [len(labels[i, split]) for i in range(n_clients)] for split in ("train", "val")})
        counts = {split: pd.DataFrame([Counter(labels[i, split]) for i in range(n_clients)], index=range(n_clients))
                  for split in ("train", "val")}
        classes = sorted(counts["train"].columns.union(counts["val"].columns))  # same columns for both splits
        train_counts, val_counts = (counts[s].reindex(columns=classes).fillna(0).astype(int) for s in ("train", "val"))

    test_counts = None
    test_labels = CLI / args["testDatasetPath"] if args.get("testDatasetPath") else None
    if test_labels is not None and test_labels.is_file() and test_labels.suffix == ".csv":
        test_counts = pd.Series(Counter(read_labels(test_labels, column))).sort_index()

    cli_log = (folder / "cli.log").read_text(errors="replace") if (folder / "cli.log").exists() else None

    return Run(folder, args, task, logs, complete, test, sizes, train_counts, val_counts, test_counts, cli_log)


def baselines(run: Run) -> pd.DataFrame | None:
    """
    Accuracy of two trivial predictors on each client's training and validation sets and on the test set, one row per client:
    - random: every client predicts a class uniformly at random for every sample, expected accuracy 1 / classes on any data
    - majority: every client predicts for every sample the most frequent class of its training set (ties: first class by name)
    Columns random, majority_train, majority_val, majority_test (NaN without the data). None without prepared partitions
    """
    if run.train_counts is None:
        return None
    majority = run.train_counts.idxmax(axis=1)  # class predicted by each client
    hit = lambda counts: pd.Series([counts.loc[i, c] for i, c in majority.items()], index=majority.index)
    with np.errstate(invalid="ignore", divide="ignore"):  # empty validation sets: NaN
        df = pd.DataFrame({
            "random": 1 / run.n_classes if run.n_classes else np.nan,
            "majority_train": hit(run.train_counts) / run.train_counts.sum(axis=1),
            "majority_val": hit(run.val_counts) / run.val_counts.sum(axis=1),
            "majority_test": (majority.map(run.test_counts).fillna(0) / run.test_counts.sum()
                              if run.test_counts is not None else np.nan),
        })
    return df.rename_axis("client")


def majority_accuracy(run: Run, split: str) -> float:
    """
    Majority-class accuracy of the clients on split (train, val or test), averaged over the clients as the curves of the notebooks:
    weighted by the clients' samples on their training and validation sets, a plain mean on the test set. NaN without the data
    """
    base = baselines(run)
    if base is None:
        return np.nan
    values = base[f"majority_{split}"].dropna()
    weights = run.sizes.loc[values.index, f"n_{split}"] if split in ("train", "val") else pd.Series(1, index=values.index)
    return float((values * weights).sum() / weights.sum()) if weights.sum() else np.nan
