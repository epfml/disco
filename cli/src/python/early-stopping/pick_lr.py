"""
Pick the learning rate of each task from a learning-rate sweep (e.g. results/es_lr_r50)

Score of a run: the best validation accuracy of the global model over the rounds, after smoothing
(postAggregationValidationAccuracy, averaged over the clients and weighted by their validation samples,
smoothed as in the analysis notebooks: exponential moving average with weight ALPHA on the new value).
The test set is never used.

Per task (dataset and model), the learning rates whose score is within TOLERANCE of the best are tied,
and the smallest of them is picked, as it trains the most stably.
A pick at the smallest or largest learning rate of the grid is flagged: the optimum may lie outside it.

Usage: python pick_lr.py [experiment] [--alpha 0.5] [--tolerance 0.01] [--out picked.json]
  experiment: a folder of results/ (default es_lr_r50) or a path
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


def score_runs(folder: Path, alpha: float) -> pd.DataFrame:
    """One row per run: task, learning rate, score and round of the smoothed peak, last validation accuracy"""
    rows = []
    for run_folder in sorted(p for p in folder.iterdir() if p.is_dir()):
        try:
            run = load_run(run_folder)
        except (FileNotFoundError, ValueError) as error:
            print(f"skipped {run_folder.name}: {error}")
            continue
        # Interrupted runs have no args: read the task and learning rate from the test ID <task>_H0_lr<lr>_r50
        match = re.match(r"(.+?)_H\d+_lr([0-9.e+-]+)_", run_folder.name)
        task = run.args.get("task") or (match and match.group(1))
        lr = run.args.get("learningRate") or (match and float(match.group(2)))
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
            "lr": float(lr),
            "score": smoothed.max(),
            "peak_round": int(smoothed.idxmax()),
            "rounds": len(accuracy),
            "final": accuracy.iloc[-1],
            "complete": run.complete,
        })
    if not rows:
        sys.exit(f"no run to score in {folder}")
    return pd.DataFrame(rows).sort_values(["task", "lr"], ignore_index=True)


def pick(runs: pd.DataFrame, tolerance: float) -> pd.DataFrame:
    """One row per task: picked learning rate, best score, tied learning rates and warnings"""
    rows = []
    for task, df in runs.groupby("task", sort=False):
        done = df[df["complete"]]
        warnings = []
        if len(done) < len(df):
            warnings.append(f"not finished: lr {', '.join(f'{lr:g}' for lr in df.loc[~df['complete'], 'lr'])}")
        if done.empty:
            rows.append({"task": task, "lr": None, "score": None, "best": None, "tied": "", "warnings": "; ".join(warnings)})
            continue
        best = done["score"].max()
        tied = done[done["score"] >= best - tolerance]
        lr = tied["lr"].min()
        if lr == df["lr"].min():
            warnings.append("smallest lr of the grid: try a smaller one")
        if done.loc[done["score"].idxmax(), "lr"] == df["lr"].max():
            warnings.append("best score at the largest lr of the grid: try a larger one")
        rows.append({
            "task": task,
            "lr": lr,
            "score": done.loc[done["lr"] == lr, "score"].iloc[0],
            "best": best,
            "tied": ", ".join(f"{x:g}" for x in tied["lr"]),
            "warnings": "; ".join(warnings),
        })
    return pd.DataFrame(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("experiment", nargs="?", default="es_lr_r50")
    parser.add_argument("--alpha", type=float, default=0.5, help="weight of the new value in the smoothing, 1: no smoothing (default 0.5)")
    parser.add_argument("--tolerance", type=float, default=0.01, help="accuracy within which learning rates are tied (default 0.01: 1 point)")
    parser.add_argument("--out", type=Path, help="write the picked learning rate of each task to this JSON file")
    args = parser.parse_args()

    folder = Path(args.experiment).expanduser()
    folder = folder if folder.is_absolute() or folder.exists() else RESULTS / args.experiment
    runs = score_runs(folder, args.alpha)
    picks = pick(runs, args.tolerance)

    pd.set_option("display.width", 200)
    pd.set_option("display.max_colwidth", 80)
    print(f"\nRuns of {folder} (score: best smoothed validation accuracy of the global model)\n")
    for task, df in runs.groupby("task", sort=False):
        lr = picks.set_index("task").loc[task, "lr"]
        table = df.drop(columns="task").assign(picked=df["lr"].eq(lr).map({True: "<-", False: ""}))
        print(task)
        print(table.to_string(index=False, float_format=lambda x: f"{x:.4g}"), "\n")

    print(f"Picked learning rates (smallest within {args.tolerance:g} of the best score)\n")
    print(picks.to_string(index=False, float_format=lambda x: f"{x:.4g}", na_rep="-"))

    if args.out:
        args.out.write_text(json.dumps({r.task: r.lr for r in picks.itertuples()}, indent=2) + "\n")
        print(f"\nwritten to {args.out}")


if __name__ == "__main__":
    main()
