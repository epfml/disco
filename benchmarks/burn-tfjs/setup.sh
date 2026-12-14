#!/bin/bash
# Downloads MNIST, builds the native binary and the WebAssembly package, and stages the browser page.
# Requires: rustup, cargo, `pnpm ci` run at the repository root (for tf.min.js), python3.
set -euo pipefail
cd "$(dirname "$0")"

mkdir -p data
for f in train-images-idx3-ubyte train-labels-idx1-ubyte t10k-images-idx3-ubyte t10k-labels-idx1-ubyte; do
  [ -f "data/$f" ] || { curl -sfO --output-dir data "https://storage.googleapis.com/cvdf-datasets/mnist/$f.gz" && gunzip -f "data/$f.gz"; }
done

cargo build --release --features simd,rayon,gpu

rustup target add wasm32-unknown-unknown
# wasm-bindgen-cli must match the wasm-bindgen version in Cargo.lock
WB_VERSION=$(grep -A1 '^name = "wasm-bindgen"$' Cargo.lock | sed -n 's/version = "\(.*\)"/\1/p')
command -v wasm-bindgen >/dev/null && wasm-bindgen --version | grep -q "$WB_VERSION" || cargo install wasm-bindgen-cli --version "$WB_VERSION"
# web_sys_unstable_apis exposes WebGPU in web-sys; simd128 enables the flex SIMD kernels
RUSTFLAGS='-C target-feature=+simd128 --cfg web_sys_unstable_apis' \
  cargo build --release --lib --target wasm32-unknown-unknown --features simd,webgpu
wasm-bindgen --target web --no-typescript --out-dir web/pkg-gpu target/wasm32-unknown-unknown/release/burn_mnist.wasm

cp "$(node -p 'require.resolve("@tensorflow/tfjs/dist/tf.min.js", { paths: ["../../discojs"] })')" web/
ln -sfn ../data web/data
