"""
Replay early-stopping rules on a run
A rule gives its stop round, the last round it trains,
and keeps the global model of that round. None means the rule never fires: the run trains every round.
"""

import json

import numpy as np
import pandas as pd

CONFLICT_CACHE = "conflict_rate.json"  # in the folder of the run, written by cached_conflict_rate

VALIDATION_RULES = {  # name: (signal, minimize)
    "val loss": ("val_loss", True),
    "val loss smoothed": ("val_loss_smoothed", True),
    "val accuracy": ("val_accuracy", False),
    "val accuracy smoothed": ("val_accuracy_smoothed", False),
}
THRESHOLD_RULES = {  # name: signal, stops when it reaches the threshold
    "FLrce": "conflict_rate",
    "FLrce smoothed": "conflict_rate_smoothed",
}
RULES = [*VALIDATION_RULES, *THRESHOLD_RULES]


def missing(run) -> str | None:
    """What the run lacks to replay the rules, None if it has everything"""
    if run.test is None:
        return "no test set (--testDatasetPath)"
    if run.parameters is None:
        return "no round models (--saveRoundModels)"
    if run.logs["postAggregationValidationLoss"].isna().all():
        return "no validation of the global model (--validationMode after or both)"
    return None


def signals(run, alpha: float) -> pd.DataFrame:
    """One row per round: test loss and accuracy, validation loss and accuracy (raw, and smoothed
    with weight alpha on the new value), training loss and accuracy, and conflict rate (raw and smoothed).
    The conflict rate is read from the cache of the run if it has one, and written to it otherwise"""
    df = run.test.add_prefix("test_").join(validation(run).add_prefix("val_")).join(training(run).add_prefix("train_"))
    for metric in ("loss", "accuracy"):
        df[f"val_{metric}_smoothed"] = df[f"val_{metric}"].ewm(alpha=alpha, adjust=False).mean()
    df["conflict_rate"] = cached_conflict_rate(run)
    df["conflict_rate_smoothed"] = df["conflict_rate"].ewm(alpha=alpha, adjust=False).mean()
    return df


def stops(signals: pd.DataFrame, patience: int, min_delta: float, threshold: float) -> dict:
    """Stop round of each rule, None if it never fires"""
    result = {name: patience_stop(signals[s], patience, min_delta, minimize) for name, (s, minimize) in VALIDATION_RULES.items()}
    result |= {name: threshold_stop(signals[s], threshold) for name, s in THRESHOLD_RULES.items()}
    return result


def sweep(signals: pd.DataFrame, patiences, thresholds, min_delta: float) -> pd.DataFrame:
    """Stop round and test accuracy of the kept model for every setting:
    each patience for the validation rules, each threshold for the FLrce rules. A rule that never fires (fired is False) stops at the last round"""
    rows = [(name, p, patience_stop(signals[s], p, min_delta, minimize)) for name, (s, minimize) in VALIDATION_RULES.items() for p in patiences]
    rows += [(name, t, threshold_stop(signals[s], t)) for name, s in THRESHOLD_RULES.items() for t in thresholds]
    df = pd.DataFrame(rows, columns=["rule", "setting", "stop_round"])
    df["fired"] = df["stop_round"].notna()
    df["stop_round"] = df["stop_round"].fillna(signals.index[-1]).astype(int)
    df["test_accuracy"] = signals["test_accuracy"].loc[df["stop_round"]].to_numpy()
    return df


def validation(run) -> pd.DataFrame:
    """Loss and accuracy of the global model after each round on the clients' validation sets,
    averaged over the clients and weighted by the number of samples"""
    per_client = run.logs.groupby(["round", "user_index"]).last()  # the values are repeated on each epoch of the round
    n_val = run.sizes["n_val"] if run.sizes is not None else 1
    columns = {}
    for metric in ("loss", "accuracy"):
        values = per_client[f"postAggregationValidation{metric.title()}"].unstack()  # rounds x clients
        columns[metric] = (values * n_val).sum(axis=1) / (values.notna() * n_val).sum(axis=1)
    return pd.DataFrame(columns)


def training(run) -> pd.DataFrame:
    """Loss and accuracy of the clients' local models on their training sets, at the last epoch of each round,
    averaged over the clients and weighted by the number of samples. Unlike test and validation, it is not the global model"""
    per_client = run.logs.groupby(["round", "user_index"]).last()  # last epoch of the round
    n_train = run.sizes["n_train"] if run.sizes is not None else 1
    columns = {}
    for metric in ("loss", "accuracy"):
        values = per_client[f"training{metric.title()}"].unstack()  # rounds x clients
        columns[metric] = (values * n_train).sum(axis=1) / (values.notna() * n_train).sum(axis=1)
    return pd.DataFrame(columns)


def cosines(run) -> np.ndarray:
    """(rounds, clients, clients): cosines between the clients' updates of each round"""
    return update_cosines(run.client_models, run.global_models[:-1, None])  # global_models[r]: the model round r starts from


def update_cosines(client_models: np.ndarray, starts: np.ndarray) -> np.ndarray:
    """(..., clients, clients): cosines between the clients' updates, client_models (..., clients, parameters) minus starts"""
    updates = (client_models - starts).astype(np.float64)
    updates /= np.linalg.norm(updates, axis=-1, keepdims=True) # normalize each client's update vector
    return updates @ updates.swapaxes(-1, -2) # product gives cosines between clients' updates


def cached_conflict_rate(run) -> pd.Series:
    """conflict_rate of the run, kept in CONFLICT_CACHE in its folder: it is the only signal that reads the round models,
    gigabytes on the large models. Computed again when the run has trained more rounds than the cache holds"""
    cache = run.folder / CONFLICT_CACHE
    if cache.exists():
        rates = json.loads(cache.read_text())
        if len(rates) == run.rounds:
            return pd.Series(rates)
    # round by round: cosines(run) would hold the models of every round in memory
    rates = conflict_rate(np.stack([update_cosines(clients, start) for start, clients in map(run.round_models, range(run.rounds))]))
    partial = cache.with_suffix(".tmp")  # renamed once whole: an interrupted write leaves no truncated cache
    partial.write_text(json.dumps(rates.tolist()))
    partial.replace(cache)
    return rates


def conflict_rate(cos: np.ndarray) -> pd.Series:
    """FLrce: per round, share of the client pairs whose updates conflict (negative cosine)"""
    pairs = np.triu_indices(cos.shape[1], k=1) # keep only the upper triangular part (for unique client pairs)
    return pd.Series((cos[:, pairs[0], pairs[1]] < 0).mean(axis=1))


def patience_stop(values: pd.Series, patience: int, min_delta: float = 0.0, minimize: bool = True) -> int | None:
    """First round after `patience` rounds without improving the best value by more than min_delta,
    a fraction of the current value (0.001: 0.1 %)"""
    values = values.to_numpy() if minimize else -values.to_numpy()
    best = 0
    for r in range(1, len(values)):
        if values[best] - values[r] > min_delta * abs(values[r]):
            best = r
        elif r - best >= patience:
            return r
    return None


def threshold_stop(values: pd.Series, threshold: float) -> int | None:
    """First round where the value reaches the threshold"""
    reached = values.index[values >= threshold]
    return int(reached[0]) if len(reached) else None


def evaluate(stops: dict, test_accuracy: pd.Series, epsilon: float) -> pd.DataFrame:
    """
    One row per rule, after three references: no early stopping, the best test round (oracle)
    and the first round within epsilon of the best test accuracy.
    Columns: whether the rule fired, stop round, test accuracy of the kept model, gap to the best test accuracy,
    difference to no early stopping (positive is better), rounds saved,
    timing error (stop round minus the round within epsilon, negative is too early)
    """
    last = int(test_accuracy.index[-1])
    within = int(test_accuracy.index[test_accuracy >= test_accuracy.max() - epsilon][0])
    references = {"no ES": last, "best test (oracle)": int(test_accuracy.idxmax()), "within epsilon of best": within}

    rows = [(name, None, stop) for name, stop in references.items()]
    rows += [(name, stop is not None, last if stop is None else stop) for name, stop in stops.items()]
    table = pd.DataFrame(rows, columns=["method", "fired", "stop_round"]).set_index("method")
    table["test_accuracy"] = test_accuracy.loc[table["stop_round"]].to_numpy()
    table["gap_to_best"] = test_accuracy.max() - table["test_accuracy"]
    table["vs_no_es"] = table["test_accuracy"] - test_accuracy[last]
    table["rounds_saved"] = last - table["stop_round"]
    table["timing_error"] = table["stop_round"] - within
    return table
