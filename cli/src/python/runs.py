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
    class_counts: pd.DataFrame | None  # samples of each class per client, training and validation
    cli_log: str | None  # output of the CLI, written by run_experiments.py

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

    sizes = class_counts = None
    partitions = CLI / args["datasetPath"] if args.get("datasetPath") else None
    if partitions is not None and (partitions / "client_0" / "train.csv").exists():
        column = task.get("outputColumn", "label")  # tabular tasks name their label column
        labels = {
            (i, split): read_labels(partitions / f"client_{i}" / f"{split}.csv", column)
            for i in range(n_clients)
            for split in ("train", "val")
        }
        sizes = pd.DataFrame({f"n_{split}": [len(labels[i, split]) for i in range(n_clients)] for split in ("train", "val")})
        class_counts = pd.DataFrame([Counter(labels[i, "train"] + labels[i, "val"]) for i in range(n_clients)]).fillna(0).astype(int)
        class_counts = class_counts[sorted(class_counts.columns)]

    cli_log = (folder / "cli.log").read_text(errors="replace") if (folder / "cli.log").exists() else None

    return Run(folder, args, task, logs, complete, test, sizes, class_counts, cli_log)
