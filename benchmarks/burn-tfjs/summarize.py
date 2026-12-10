"""Aggregate native + browser JSONL results: mean ± std over repetitions."""
import json, statistics, sys

rows = [json.loads(l) for f in sys.argv[1:] for l in open(f) if l.strip()]
order = ["tfjs-webgl", "burn-cpu", "burn-webgpu", "node-wasm", "native-cpu1", "native-cpu8", "native-metal"]
groups = {}
for r in rows:
    if r.get("error"):
        print("ERROR", r)
        continue
    groups.setdefault((r["model"], r["runtime"]), []).append(r)

def ms(xs):
    m = statistics.mean(xs)
    s = statistics.stdev(xs) if len(xs) > 1 else 0
    return m, s

print("| Model | Runtime | n | Epoch 1 (s) | Epoch 2 (s) | Throughput (img/s) | CV | Test acc |")
print("|---|---|---|---|---|---|---|---|")
for model in ["small", "large"]:
    for rt in order:
        g = groups.get((model, rt))
        if not g:
            continue
        n = g[0]["train_n"]
        e1 = ms([r["epochs"][0]["seconds"] for r in g])
        e2 = ms([r["epochs"][1]["seconds"] for r in g])
        tp = ms([n / r["epochs"][1]["seconds"] for r in g])
        acc = ms([r["epochs"][1]["test_acc"] for r in g])
        print(f"| {model} | {rt} | {len(g)} | {e1[0]:.2f} ± {e1[1]:.2f} | {e2[0]:.2f} ± {e2[1]:.2f} | {tp[0]:.0f} ± {tp[1]:.0f} | {e2[1]/e2[0]*100:.1f}% | {acc[0]*100:.2f}% ± {acc[1]*100:.2f} |")
