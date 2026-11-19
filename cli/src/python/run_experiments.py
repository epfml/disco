"""
Run the experiments of a JSON suite with the CLI, in parallel up to --jobs

Usage: python run_experiments.py [suite.json] [--jobs N]

Each experiment is the suite's `defaults` updated with its own fields
Paths are relative to cli/, and `outputPath` is set to ../results/<suite file name>/<testID> by default.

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

def run(cfg: dict) -> bool:
    """Run one experiment, return whether it succeeded"""
    output = CLI / cfg["outputPath"]
    if (output / "client0_local_log.json").exists():
        print(f"{cfg['testID']}: already done, skipped")
        return True

    output.mkdir(parents=True, exist_ok=True)
    print(f"{cfg['testID']}: started")
    with open(output / "cli.log", "w") as log:
        code = subprocess.run(command(cfg), cwd=CLI, stdout=log, stderr=subprocess.STDOUT).returncode
    print(f"{cfg['testID']}: {'finished' if code == 0 else f'failed with exit code {code}'}")
    return code == 0

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", type=Path, nargs="?", default=Path(__file__).parent / "experiments" / "basic_tests.json")
    parser.add_argument("--jobs", type=int, default=1, help="number of experiments run at the same time")
    args = parser.parse_args()

    suite = json.loads(args.suite.read_text())
    experiments = [
        {"outputPath": f"../results/{args.suite.stem}/{exp['testID']}", **suite.get("defaults", {}), **exp}
        for exp in suite["experiments"]
    ]

    # build the CLI
    subprocess.run(["pnpm", "-F", "cli", "build"], cwd=CLI, check=True)

    # run the experiments in parallel
    with ThreadPoolExecutor(args.jobs) as pool:
        succeeded = list(pool.map(run, experiments))

    # report failed experiments
    failed = [cfg["testID"] for cfg, ok in zip(experiments, succeeded) if not ok]
    if failed:
        print("Failed:", ", ".join(failed))

if __name__ == "__main__":
    main()
