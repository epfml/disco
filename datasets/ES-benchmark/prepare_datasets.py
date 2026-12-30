"""
This file allows to create the dataset partitions for the ES benchmark

Data:
  - Image: CIFAR-10 and CIFAR-100 (its 100 fine labels)
  - Tabular: Covertype with the binary label

Partitions:
  - 10 clients
  - 1,000 samples per client on average (80% training, 20% validation)
  - Homogeneity: IID (H0), label skew with Dir(0.5) (H1) and Dir(0.1) (H2),
    and quantity skew (H3): IID labels, the clients share the 10,000 samples of H0 following Dir(0.5)
  - One set of partitions per seed: the seed draws the samples of each client, their order, the class
    proportions of the label skew and the client sizes of the quantity skew. The train and test sets are the same for every seed.

Needs:
  - Raw CIFAR-10 data in datasets/ES-benchmark/raw/cifar10, downloadable from https://www.cs.toronto.edu/~kriz/cifar-10-python.tar.gz
  - Raw CIFAR-100 data in datasets/ES-benchmark/raw/cifar100, downloadable from https://www.cs.toronto.edu/~kriz/cifar-100-python.tar.gz
    (the files of the archive's cifar-100-python/ folder: meta, train, test)

Usage: python prepare_datasets.py [cifar10] [cifar100] [covertype] [--seeds 0 1 2]
  (all the datasets and seed 0 by default; seeds can be added later, the images are written once)
  - Raw Covertype data in datasets/ES-benchmark/raw/covertype, downloadable from https://www.kaggle.com/datasets/aashish31476/covertype-dataset/download?datasetVersionNumber=2

Writes:
    datasets/ES-benchmark/
      cifar10/, cifar100/
        test/                        <i>.png and labels.csv (filename,label)
        train/                       <i>.png and labels.csv (filename,label)
        partitions/
          seed_<s>/
            H<n>/
              client_<c>/
                train.csv           (filename,label)
                val.csv             (filename,label)
      covertype/
        train.csv
        test.csv
        partitions/
          seed_<s>/
            H<n>/
              standardization.json  (pooled statistics of the clients' training rows, for the test set)
              client_<c>/
                train.csv
                val.csv
"""

import argparse
import csv
import json
import pickle
from pathlib import Path
import numpy as np
from PIL import Image

# File is at datasets/ES-benchmark/prepare_datasets.py
FOLDER = Path(__file__).resolve().parent

CLIENTS = 10
SAMPLES = 1000  # per client, on average with the quantity skew
VALIDATION = 0.2  # share of each client's samples
MIN_SAMPLES = 10  # smallest client of the quantity skew, as NIID-Bench
# (name, alpha for the label skew, alpha for the quantity skew)
LEVELS = (("H0", False, False), ("H1", 0.5, False), ("H2", 0.1, False), ("H3", False, 0.5))
TEST_SEED = 0  # Covertype has no official test set: it is drawn with this seed, the same for every partition seed

CIFAR10_URL = "https://www.cs.toronto.edu/~kriz/cifar-10-python.tar.gz"
CIFAR100_URL = "https://www.cs.toronto.edu/~kriz/cifar-100-python.tar.gz"
COVERTYPE_URL = "https://www.kaggle.com/datasets/aashish31476/covertype-dataset/download?datasetVersionNumber=2"

COVERTYPE_COLUMNS = [
    "Elevation",
    "Aspect",
    "Slope",
    "Horizontal_Distance_To_Hydrology",
    "Vertical_Distance_To_Hydrology",
    "Horizontal_Distance_To_Roadways",
    "Hillshade_9am",
    "Hillshade_Noon",
    "Hillshade_3pm",
    "Horizontal_Distance_To_Fire_Points",
    "Wilderness_Area",
    "Soil_Type",
    "Lodgepole_Pine",
]


def split(labels: np.ndarray, label_skew_alpha: float, quantity_skew_alpha: float, seed: int) -> list[np.ndarray]:
    """Indices of the samples of each client, in the order it trains on them."""
    rng = np.random.default_rng(seed)

    if not label_skew_alpha:
        # Simply shuffle the labels and split in CLIENTS
        pool = rng.permutation(len(labels))[: CLIENTS * SAMPLES]
        if not quantity_skew_alpha:
            return np.split(pool, CLIENTS)

        # Quantity skew, as NIID-Bench: the clients share the pool following proportions drawn from Dir(alpha),
        # drawn again until every client has MIN_SAMPLES. The smaller alpha, the more the sizes differ.
        # The pool is the one of the IID split of the same seed: only the client sizes differ
        while True:
            proportions = rng.dirichlet(np.full(CLIENTS, quantity_skew_alpha))
            if proportions.min() * len(pool) >= MIN_SAMPLES:
                return np.split(pool, (np.cumsum(proportions) * len(pool)).astype(int)[:-1])

    # Label skew: each client draws its own class proportions from Dir(alpha),
    # the smaller alpha, the more each client concentrates on a few classes

    # First create shuffled sample pools for the each class
    classes = np.unique(labels)
    pools = [list(rng.permutation(np.flatnonzero(labels == c))) for c in classes]

    splits = []
    for _ in range(CLIENTS):
        proportions = rng.dirichlet(np.full(len(classes), label_skew_alpha))
        client = []
        for _ in range(SAMPLES):
            # Pick a class following the proportions, skipping classes with no samples left
            weights = proportions * np.array([len(pool) > 0 for pool in pools])
            c = rng.choice(len(classes), p=weights / weights.sum())
            client.append(pools[c].pop())
        splits.append(rng.permutation(client))  # mix the classes so that validation is not a single class

    return splits


def validation_split(idx: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Validation and training indices of a client: its first samples, a share VALIDATION of them, are the validation set"""
    n = round(VALIDATION * len(idx))
    return idx[:n], idx[n:]


def raw_folder(name: str, url: str) -> Path:
    folder = FOLDER / "raw" / name
    if not folder.exists():
        raise FileNotFoundError(f"{folder} not found, download the raw data from {url}")
    return folder


def write_labels(path: Path, filenames, labels: np.ndarray, names: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="") as f:
        csv.writer(f).writerows([("filename", "label"), *((i, names[y]) for i, y in zip(filenames, labels))])


def write_images(folder: Path, images: np.ndarray, labels: np.ndarray, names: list[str]) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for i, image in enumerate(images):
        Image.fromarray(image).save(folder / f"{i}.png")
    write_labels(folder / "labels.csv", range(len(labels)), labels, names)


def write_rows(path: Path, rows: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="") as f:
        csv.writer(f).writerows([COVERTYPE_COLUMNS, *rows.tolist()])


def unpickle(path: Path) -> dict:
    with open(path, "rb") as f:
        return pickle.load(f, encoding="latin1")


# Layout of the raw CIFAR archives: download url, metadata file and its key for the label names,
# training files, test file, key of the labels in the training and test files
CIFAR = {
    "cifar10": (CIFAR10_URL, "batches.meta", "label_names", [f"data_batch_{i}" for i in range(1, 6)], "test_batch", "labels"),
    "cifar100": (CIFAR100_URL, "meta", "fine_label_names", ["train"], "test", "fine_labels"),
}


def cifar(name: str, seeds: list[int]) -> None:
    url, meta, names_key, train_files, test_file, labels_key = CIFAR[name]
    raw = raw_folder(name, url)
    names = unpickle(raw / meta)[names_key]
    batches = [unpickle(raw / f) for f in train_files]
    test = unpickle(raw / test_file)

    # Helper to convert rows of CIFAR data to images
    def images(rows):
        return np.asarray(rows, dtype=np.uint8).reshape(-1, 3, 32, 32).transpose(0, 2, 3, 1)

    x = images(np.concatenate([b["data"] for b in batches]))
    y = np.concatenate([b[labels_key] for b in batches])
    out = FOLDER / name
    # The images are the same for every seed: written once (labels.csv is written last)
    if not (out / "train" / "labels.csv").exists():
        write_images(out / "train", x, y, names)
    if not (out / "test" / "labels.csv").exists():
        write_images(out / "test", images(test["data"]), np.asarray(test[labels_key]), names)

    # client CSVs reference the images of train/ by their path from the client's folder
    for seed in seeds:
        for level, label_skew, quantity_skew in LEVELS:
            clients = split(y, label_skew, quantity_skew, seed)
            for c, idx in enumerate(clients):
                folder = out / "partitions" / f"seed_{seed}" / level / f"client_{c}"
                val, train = validation_split(idx)
                write_labels(folder / "val.csv", [f"../../../../train/{i}" for i in val], y[val], names)
                write_labels(folder / "train.csv", [f"../../../../train/{i}" for i in train], y[train], names)
            print(f"{name} seed {seed} {level}: samples per client {[len(i) for i in clients]}, classes per client {[len(np.unique(y[i])) for i in clients]}")


def covertype(seeds: list[int]) -> None:
    data = np.loadtxt(raw_folder("covertype", COVERTYPE_URL) / "covtype.data", delimiter=",", dtype=np.int64)
    # covtype.data: 
    #   Initial: 10 numerical columns, 4 wilderness areas and 40 soil types one-hot, cover type
    #   Converted: 10 numerical columns, wilderness area as 1..4, soil type as 1..40, cover type 2 as binary
    rows = np.column_stack(
        [
            data[:, :10],
            data[:, 10:14].argmax(1) + 1,  # wilderness area 1..4
            data[:, 14:54].argmax(1) + 1,  # soil type 1..40
            data[:, 54] == 2,  # cover type 2 is lodgepole pine
        ]
    ).astype(np.int64)

    rows = rows[np.random.default_rng(TEST_SEED).permutation(len(rows))] # shuffle the rows with the fixed seed
    test, train = rows[:10_000], rows[10_000:] # split
    out = FOLDER / "covertype"
    write_rows(out / "train.csv", train)
    write_rows(out / "test.csv", test)

    # client CSVs hold the full rows
    for seed in seeds:
        for level, label_skew, quantity_skew in LEVELS:
            partition = out / "partitions" / f"seed_{seed}" / level
            clients = split(train[:, -1], label_skew, quantity_skew, seed)
            for c, idx in enumerate(clients):
                folder = partition / f"client_{c}"
                val, training = validation_split(idx)
                write_rows(folder / "val.csv", train[val])
                write_rows(folder / "train.csv", train[training])

            # Standardization of the numerical columns pooled over all clients' training rows,
            # in DISCO's model metadata format (population std, as DISCO), to preprocess the test set
            numerical = train[np.concatenate([validation_split(idx)[1] for idx in clients]), :10]
            stats = {
                "means": dict(zip(COVERTYPE_COLUMNS[:10], numerical.mean(0).tolist())),
                "stds": dict(zip(COVERTYPE_COLUMNS[:10], numerical.std(0).tolist())),
            }
            with open(partition / "standardization.json", "w") as f:
                json.dump({"tabularStandardization": stats}, f, indent=2)
            print(f"covertype seed {seed} {level}: samples per client {[len(i) for i in clients]}, lodgepole pine share per client {[round(float(train[i, -1].mean()), 2) for i in clients]}")


DATASETS = {
    "cifar10": lambda seeds: cifar("cifar10", seeds),
    "cifar100": lambda seeds: cifar("cifar100", seeds),
    "covertype": covertype,
}

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("datasets", nargs="*", help=f"datasets to prepare among {', '.join(DATASETS)} (default: all)")
    parser.add_argument("--seeds", type=int, nargs="+", default=[0], help="seeds of the partitions to write (default: 0)")
    args = parser.parse_args()
    if unknown := set(args.datasets) - set(DATASETS):
        parser.error(f"unknown datasets: {', '.join(sorted(unknown))}")
    for dataset in args.datasets or DATASETS:
        DATASETS[dataset](args.seeds)
