"""
Pick the learning rate of each task and heterogeneity level from a learning-rate sweep
(e.g. results/es_lr_r75 for H0, results/es_lr_H1_r100, results/es_lr_H2_r125, results/es_lr_H3_r100)

Score of a run: the best validation accuracy of the global model over the rounds, after smoothing
(postAggregationValidationAccuracy, averaged over the clients and weighted by their validation samples,
smoothed as in the analysis notebooks: exponential moving average with weight ALPHA on the new value).
The test set is never used.

A sweep over seeds (results/<suite>/<testID>_s<seed>) is averaged per task, level and learning rate:
the score of a learning rate is the mean of the scores of its seeds, its rounds (peak, plateau) their medians.
The level (H0, H1, H2, H3) is the folder of the partitions: a learning rate is picked for each level found in the sweep.

Per task (dataset and model) and level, the learning rates whose score is within TOLERANCE of the best are tied.
Among them, those that plateau within the rounds are kept: the smoothed accuracy first comes within TOLERANCE
of its peak at least PATIENCE rounds before the last, so that it gains less than TOLERANCE over these rounds
and a patience rule up to PATIENCE can fire. The round of the peak itself is not used: on a flat and noisy curve it falls anywhere.
The smallest of them is picked, as it trains the most stably.
If no tied learning rate plateaus, the smallest tied one is picked and flagged: the rounds are too few.
A pick at the smallest or largest learning rate of the grid is flagged: the optimum may lie outside it.

Usage: python pick_lr.py [experiment] [--alpha 0.5] [--tolerance 0.01] [--patience 15] [--out picked.json]
  experiment: a folder of results/ (default es_lr_r75) or a path
"""

import argparse
import json
import re
import sys
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.append(str(HERE.parent))  # runs.py
import early_stopping as es  # noqa: E402
from runs import load_run  # noqa: E402

RESULTS = HERE.parents[3] / "results"
GROUP = ["task", "level"]  # a learning rate is picked for each


def score_runs(folder: Path, alpha: float, tolerance: float) -> pd.DataFrame:
    """One row per run: task, level (H0 to H3, empty if unknown), learning rate, seed, score and round of the smoothed peak,
    plateau round (the first within `tolerance` of the peak), last validation accuracy"""
    rows = []
    for run_folder in sorted(p for p in folder.iterdir() if p.is_dir()):
        try:
            run = load_run(run_folder)
        except (FileNotFoundError, ValueError) as error:
            print(f"skipped {run_folder.name}: {error}")
            continue
        # Interrupted runs have no args: read the task, level, learning rate and seed from the test ID <task>_H0_lr<lr>_r75_s<seed>
        match = re.match(r"(.+?)_(H\d+)_lr([0-9.e+-]+)_", run_folder.name)
        seed_match = re.search(r"_s(\d+)$", run_folder.name)
        task = run.args.get("task") or (match and match.group(1))
        lr = run.args.get("learningRate") or (match and float(match.group(3)))
        partitions = Path(run.args.get("datasetPath") or "").name  # .../partitions/seed_0/H1
        level = partitions if re.fullmatch(r"H\d+", partitions) else (match.group(2) if match else "")
        seed = run.args.get("seed", seed_match and int(seed_match.group(1)))
        if task is None or lr is None:
            print(f"skipped {run_folder.name}: task or learning rate unknown")
            continue
        accuracy = es.validation(run)["accuracy"]
        if accuracy.isna().all():
            print(f"skipped {run_folder.name}: no validation of the global model (--validationMode after or both)")
            continue
        smoothed = accuracy.ewm(alpha=alpha, adjust=False).mean()
        rows.append({
            "task": task,
            "level": level,
            "lr": float(lr),
            "seed": 0 if seed is None else int(seed),  # a sweep without seeds is one seed
            "score": smoothed.max(),
            "peak_round": int(smoothed.idxmax()),
            "plateau_round": int(smoothed.index[smoothed >= smoothed.max() - tolerance][0]),
            "rounds": len(accuracy),
            "final": accuracy.iloc[-1],
            "complete": run.complete,
        })
    if not rows:
        sys.exit(f"no run to score in {folder}")
    return pd.DataFrame(rows).sort_values([*GROUP, "lr", "seed"], ignore_index=True)


def average(runs: pd.DataFrame, patience: int) -> pd.DataFrame:
    """
    One row per task, level and learning rate, over its seeds: number of seeds, mean and standard deviation of the score,
    median peak and plateau rounds, rounds, mean last validation accuracy, whether every seed finished,
    whether the learning rate plateaus (its plateau round is at least `patience` rounds before the last)
    and whether it is done (all its seeds finished, with as many seeds as the other learning rates of its task and level)
    """
    rates = runs.groupby([*GROUP, "lr"], sort=False).agg(
        seeds=("seed", "nunique"),
        score=("score", "mean"),
        std=("score", "std"),  # NaN with one seed
        peak_round=("peak_round", "median"),
        plateau_round=("plateau_round", "median"),
        rounds=("rounds", "max"),
        final=("final", "mean"),
        complete=("complete", "all"),
    ).reset_index()
    rates["plateau"] = rates["plateau_round"] + patience <= rates["rounds"] - 1  # rounds are numbered from 0
    rates["done"] = rates["complete"] & (rates["seeds"] == rates.groupby(GROUP)["seeds"].transform("max"))
    return rates


def pick(rates: pd.DataFrame, tolerance: float, patience: int) -> pd.DataFrame:
    """One row per task and level: picked learning rate, its score, best score, tied learning rates and warnings"""
    rows = []
    for (task, level), df in rates.groupby(GROUP, sort=False):
        done = df[df["done"]]
        warnings = []
        if len(done) < len(df):
            warnings.append(f"not finished or seeds missing: lr {', '.join(f'{lr:g}' for lr in df.loc[~df.index.isin(done.index), 'lr'])}")
        if done.empty:
            rows.append({"task": task, "level": level, "lr": None, "score": None, "best": None, "tied": "", "warnings": "; ".join(warnings)})
            continue
        best = done["score"].max()
        tied = done[done["score"] >= best - tolerance]
        plateaued = tied[tied["plateau"]]
        if plateaued.empty:
            warnings.append(f"no tied lr plateaus by round {int(done['rounds'].max() - 1 - patience)}: train for more rounds")
        lr = (tied if plateaued.empty else plateaued)["lr"].min()
        if lr == df["lr"].min():
            warnings.append("smallest lr of the grid: try a smaller one")
        if done.loc[done["score"].idxmax(), "lr"] == df["lr"].max():
            warnings.append("best score at the largest lr of the grid: try a larger one")
        rows.append({
            "task": task,
            "level": level,
            "lr": lr,
            "score": done.loc[done["lr"] == lr, "score"].iloc[0],
            "best": best,
            "tied": ", ".join(f"{x:g}" for x in tied["lr"]),
            "warnings": "; ".join(warnings),
        })
    return pd.DataFrame(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("experiment", nargs="?", default="es_lr_r75")
    parser.add_argument("--alpha", type=float, default=0.5, help="weight of the new value in the smoothing, 1: no smoothing (default 0.5)")
    parser.add_argument("--tolerance", type=float, default=0.01, help="accuracy within which learning rates are tied, and within which of its peak a run has plateaued (default 0.01: 1 point)")
    parser.add_argument("--patience", type=int, default=15,
                        help="rounds a learning rate must stay within the tolerance of its peak to plateau: the patience rules up to it can fire (analyse_es_experiment.ipynb replays up to 39), 0: no filter (default 15)")
    parser.add_argument("--out", type=Path, help="write the picked learning rate of each task and level (<task>_<level>) to this JSON file")
    args = parser.parse_args()

    folder = Path(args.experiment).expanduser()
    folder = folder if folder.is_absolute() or folder.exists() else RESULTS / args.experiment
    if not folder.is_dir():
        sys.exit(f"{folder} not found: run the sweep first (python run_experiments.py experiments/{folder.name}.json)")
    runs = score_runs(folder, args.alpha, args.tolerance)
    rates = average(runs, args.patience)
    picks = pick(rates, args.tolerance, args.patience)

    pd.set_option("display.width", 200)
    pd.set_option("display.max_colwidth", 120)
    print(f"\nLearning rates of {folder} (score: best smoothed validation accuracy of the global model, mean over the seeds;"
          f" plateau: within {args.tolerance:g} of the peak at least {args.patience} rounds before the last)\n")
    picked = picks.set_index(GROUP)["lr"]
    for group, df in rates.groupby(GROUP, sort=False):
        table = df.drop(columns=[*GROUP, "done"]).assign(picked=df["lr"].eq(picked[group]).map({True: "<-", False: ""}))
        print(" ".join(filter(None, group)))
        print(table.to_string(index=False, float_format=lambda x: f"{x:.4g}", na_rep="-"), "\n")

    print(f"Picked learning rates (smallest that plateaus within {args.tolerance:g} of the best score)\n")
    print(picks.to_string(index=False, float_format=lambda x: f"{x:.4g}", na_rep="-"))

    if args.out:
        args.out.write_text(json.dumps({"_".join(filter(None, (r.task, r.level))): r.lr for r in picks.itertuples()}, indent=2) + "\n")
        print(f"\nwritten to {args.out}")


if __name__ == "__main__":
    main()
