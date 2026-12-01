"""
This file allows to create the dataset partitions for the ES benchmark

Data:
  - Image: CIFAR-10 and CIFAR-100 (its 100 fine labels)
  - Tabular: Covertype with the binary label

Partitions:
  - 10 clients
  - 1,000 samples per client (80% training, 20% validation)
  - Homogeneity: IID (H0) and label skew with Dir(0.1) (H2)

Needs:
  - Raw CIFAR-10 data in datasets/ES-benchmark/raw/cifar10, downloadable from https://cave.cs.toronto.edu/kriz/cifar-10-python.tar.gz
  - Raw CIFAR-100 data in datasets/ES-benchmark/raw/cifar100, downloadable from https://www.cs.toronto.edu/~kriz/cifar-100-python.tar.gz
    (the files of the archive's cifar-100-python/ folder: meta, train, test)

Usage: python prepare_datasets.py [cifar10] [cifar100] [covertype]   (all of them by default)
  - Raw Covertype data in datasets/ES-benchmark/raw/covertype, downloadable from https://www.kaggle.com/datasets/aashish31476/covertype-dataset/download?datasetVersionNumber=2

Writes:
    datasets/ES-benchmark/
      cifar10/, cifar100/
        test/                        <i>.png and labels.csv (filename,label)
        train/                       <i>.png and labels.csv (filename,label)
        partitions/
          H<n>/
            client_<c>/
              train.csv             (filename,label)
              val.csv               (filename,label)
      covertype/
        train.csv
        test.csv
        partitions/
          H<n>/
            standardization.json    (pooled statistics of the clients' training rows, for the test set)
            client_<c>/
              train.csv
              val.csv
"""

import csv
import json
import pickle
import sys
from pathlib import Path
import numpy as np
from PIL import Image

# File is at datasets/ES-benchmark/prepare_datasets.py
FOLDER = Path(__file__).resolve().parent

CLIENTS = 10
SAMPLES = 1000
VALIDATION = 200
LEVELS = (("H0", False), ("H1", 0.5), ("H2", 0.1))  # (name, alpha for the label skew)
SEED = 0  # For reproducibility: we shuffle the samples before splitting them into clients

CIFAR10_URL = "https://cave.cs.toronto.edu/kriz/cifar-10-python.tar.gz"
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


def split(labels: np.ndarray, label_skew_alpha: float) -> list[np.ndarray]:
    """Indices of the samples of each client, in the order it trains on them."""
    rng = np.random.default_rng(SEED)

    if not label_skew_alpha:
        # Simply shuffle the labels and split in CLIENTS
        return np.split(rng.permutation(len(labels))[: CLIENTS * SAMPLES], CLIENTS)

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


def cifar(name: str) -> None:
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
    write_images(out / "train", x, y, names)
    write_images(out / "test", images(test["data"]), np.asarray(test[labels_key]), names)

    # client CSVs reference the images of train/ by their path from the client's folder
    for level, label_skew in LEVELS:
        clients = split(y, label_skew)
        for c, idx in enumerate(clients):
            folder = out / "partitions" / level / f"client_{c}"
            val, train = idx[:VALIDATION], idx[VALIDATION:]
            write_labels(folder / "val.csv", [f"../../../train/{i}" for i in val], y[val], names)
            write_labels(folder / "train.csv", [f"../../../train/{i}" for i in train], y[train], names)
        print(f"{name} {level}: classes per client {[len(np.unique(y[i])) for i in clients]}")


def covertype() -> None:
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

    rows = rows[np.random.default_rng(SEED).permutation(len(rows))] # shuffle the rows with the fixed seed
    test, train = rows[:10_000], rows[10_000:] # split
    out = FOLDER / "covertype"
    write_rows(out / "train.csv", train)
    write_rows(out / "test.csv", test)

    # client CSVs hold the full rows
    for level, label_skew in LEVELS:
        clients = split(train[:, -1], label_skew)
        for c, idx in enumerate(clients):
            folder = out / "partitions" / level / f"client_{c}"
            write_rows(folder / "val.csv", train[idx[:VALIDATION]])
            write_rows(folder / "train.csv", train[idx[VALIDATION:]])

        # Standardization of the numerical columns pooled over all clients' training rows,
        # in DISCO's model metadata format (population std, as DISCO), to preprocess the test set
        numerical = train[np.concatenate([idx[VALIDATION:] for idx in clients]), :10]
        stats = {
            "means": dict(zip(COVERTYPE_COLUMNS[:10], numerical.mean(0).tolist())),
            "stds": dict(zip(COVERTYPE_COLUMNS[:10], numerical.std(0).tolist())),
        }
        with open(out / "partitions" / level / "standardization.json", "w") as f:
            json.dump({"tabularStandardization": stats}, f, indent=2)
        print(f"covertype {level}: lodgepole pine share per client {[round(float(train[i, -1].mean()), 2) for i in clients]}")


DATASETS = {"cifar10": lambda: cifar("cifar10"), "cifar100": lambda: cifar("cifar100"), "covertype": covertype}

if __name__ == "__main__":
    for dataset in sys.argv[1:] or DATASETS:
        DATASETS[dataset]()
