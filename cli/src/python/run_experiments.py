"""
Run the experiments of a JSON suite with the CLI, in parallel up to --jobs

Usage: python run_experiments.py [suite.json] [--jobs N] [--retries N] [--timeout MINUTES] [--seeds S ...]

Each experiment is the suite's `defaults` updated with its own fields
Paths are relative to cli/, and `outputPath` is set to ../results/<suite file name>/<testID> by default.

A suite with `seeds` (a list, or --seeds to run only some of them) runs each experiment once per seed:
`seed` is set to the seed (it initializes the model), `{seed}` is replaced by it in the text fields
(e.g. a `datasetPath` .../partitions/seed_{seed}/H0, the partition of that seed) and _s<seed> is added to the testID.

A failed experiment is run again up to --retries times. A client that fails can leave the CLI waiting
for it forever: --timeout kills an experiment after that many minutes, so that it counts as failed.
Experiments whose client0_local_log.json exists (written at the end of a successful run
with saveLogs) are skipped, so a suite can be run again to finish it if interrupted.
"""

import argparse
import json
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

CLI = Path(__file__).resolve().parents[2]  # the cli/ folder

def command(cfg: dict) -> list[str]:
    cmd = ["node", "dist/cli.js"]
    for key, value in cfg.items():
        if value is None or value is False:
            continue
        cmd.append(f"--{key}")
        if isinstance(value, dict):
            cmd.append(",".join(f"{k}={v}" for k, v in value.items()))
        elif value is not True:
            cmd.append(str(value))
    return cmd

def expand(suite: dict, name: str, seeds: list[int] | None = None) -> list[dict]:
    """Experiments of the suite, once per seed (of `seeds`, or else of the suite) if there are any, one seed after the other"""
    seeds = seeds or suite.get("seeds")
    experiments = []
    for seed in seeds or [None]:
        for exp in suite["experiments"]:
            cfg = {**suite.get("defaults", {}), **exp}
            if seed is not None:
                cfg = {key: value.replace("{seed}", str(seed)) if isinstance(value, str) else value for key, value in cfg.items()}
                cfg |= {"seed": seed, "testID": f"{cfg['testID']}_s{seed}"}
            experiments.append({"outputPath": f"../results/{name}/{cfg['testID']}", **cfg})
    return experiments

def missing_data(experiments: list[dict]) -> list[str]:
    """Dataset paths of the experiments that do not exist"""
    paths = {cfg[key] for cfg in experiments for key in ("datasetPath", "testDatasetPath") if cfg.get(key)}
    return sorted(path for path in paths if not (CLI / path).exists())

def run(cfg: dict, retries: int, timeout: float | None) -> bool:
    """Run one experiment, again up to `retries` times if it fails or exceeds `timeout` minutes, return whether it succeeded"""
    output = CLI / cfg["outputPath"]
    if (output / "client0_local_log.json").exists():
        print(f"{cfg['testID']}: already done, skipped")
        return True

    output.mkdir(parents=True, exist_ok=True)
    for attempt in range(retries + 1):
        print(f"{cfg['testID']}: started" + (f" (retry {attempt}/{retries})" if attempt else ""))
        # cli.log keeps the output of every attempt, a retry overwrites the other outputs
        with open(output / "cli.log", "a" if attempt else "w") as log:
            if attempt:
                log.write(f"\n=== retry {attempt}/{retries} ===\n\n")
                log.flush()
            try:
                code = subprocess.run(
                    command(cfg), cwd=CLI, stdout=log, stderr=subprocess.STDOUT,
                    timeout=timeout * 60 if timeout else None,
                ).returncode
            except subprocess.TimeoutExpired:  # the CLI is killed, e.g. stuck waiting for a failed client
                code = f"timeout after {timeout:g} min"
        if code == 0:
            print(f"{cfg['testID']}: finished")
            return True
        print(f"{cfg['testID']}: failed ({code}), see {output / 'cli.log'}")
    return False

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", type=Path, nargs="?", default=Path(__file__).parent / "experiments" / "basic_tests.json")
    parser.add_argument("--jobs", type=int, default=1, help="number of experiments run at the same time")
    parser.add_argument("--retries", type=int, default=2, help="times a failed experiment is run again (default 2)")
    parser.add_argument("--timeout", type=float, help="minutes after which an experiment is killed and counted as failed (default: none)")
    parser.add_argument("--seeds", type=int, nargs="+", help="seeds to run each experiment with (default: the `seeds` of the suite, if any)")
    args = parser.parse_args()

    experiments = expand(json.loads(args.suite.read_text()), args.suite.stem, args.seeds)
    if missing := missing_data(experiments):
        parser.error("datasets not found (for the ES benchmark: datasets/ES-benchmark/prepare_datasets.py --seeds ...):\n  " + "\n  ".join(missing))

    # build the CLI
    subprocess.run(["pnpm", "-F", "cli", "build"], cwd=CLI, check=True)

    # run the experiments in parallel
    with ThreadPoolExecutor(args.jobs) as pool:
        succeeded = list(pool.map(lambda cfg: run(cfg, args.retries, args.timeout), experiments))

    # report failed experiments
    failed = [cfg["testID"] for cfg, ok in zip(experiments, succeeded) if not ok]
    if failed:
        print("Failed:", ", ".join(failed))

if __name__ == "__main__":
    main()
