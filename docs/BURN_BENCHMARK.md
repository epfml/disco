# TF.js vs Burn training benchmark

This benchmark compares training speed of the same convolutional networks on TensorFlow.js and on [Burn](https://burn.dev), in the browser, in Node.js and natively. It supports the decision described in [BURN_TRANSITION.md](./BURN_TRANSITION.md) and runs outside of DISCO: no networking, no aggregation, only local training.

## Questions

1. How fast is Burn in the browser compared to TF.js on WebGL, which DISCO uses today?
2. Which Burn browser backend is faster: CPU (WebAssembly) or WebGPU?
3. Does the answer change for a model that benefits more from a GPU?
4. For the CLI and server: how fast is Burn's WebAssembly build in Node.js, compared to a native build?

## Results

Running everything took about 17 minutes: 9 minutes native and in Node.js, 8 minutes in the browser.

### Small model (DISCO's MNIST model, 10,000 training images per epoch)

| Configuration  | Epoch 1 (s) | Epoch 2 (s) | Throughput (img/s) | CV   | Test accuracy |
| -------------- | ----------- | ----------- | ------------------ | ---- | ------------- |
| `native-cpu8`  | 1.48 ± 0.01 | 1.48 ± 0.03 | 6744 ± 145         | 2.2% | 94.27%        |
| `native-metal` | 2.28 ± 0.57 | 1.75 ± 0.01 | 5703 ± 19          | 0.3% | 95.32%        |
| `native-cpu1`  | 3.82 ± 0.02 | 3.79 ± 0.03 | 2636 ± 22          | 0.8% | 94.27%        |
| `tfjs-webgl`   | 5.44 ± 0.02 | 4.88 ± 0.04 | 2048 ± 18          | 0.9% | 95.20% ± 0.50 |
| `burn-webgpu`  | 5.75 ± 0.02 | 5.33 ± 0.01 | 1875 ± 3           | 0.1% | 95.32%        |
| `burn-cpu`     | 5.56 ± 0.01 | 5.46 ± 0.03 | 1833 ± 9           | 0.5% | 94.19%        |
| `node-wasm`    | 6.14 ± 0.02 | 6.04 ± 0.01 | 1656 ± 3           | 0.2% | 94.19%        |

### Large model (~13× the compute, 5,000 training images per epoch)

| Configuration  | Epoch 1 (s)  | Epoch 2 (s)  | Throughput (img/s) | CV    | Test accuracy |
| -------------- | ------------ | ------------ | ------------------ | ----- | ------------- |
| `native-cpu8`  | 4.62 ± 1.04  | 4.47 ± 0.77  | 1138 ± 178         | 17.2% | 96.73%        |
| `native-metal` | 6.00 ± 0.23  | 5.66 ± 0.01  | 883 ± 2            | 0.2%  | 96.84%        |
| `tfjs-webgl`   | 8.73 ± 0.04  | 8.30 ± 0.13  | 603 ± 10           | 1.6%  | 96.25% ± 0.68 |
| `burn-webgpu`  | 10.34 ± 0.05 | 9.95 ± 0.05  | 502 ± 2            | 0.5%  | 96.84%        |
| `native-cpu1`  | 12.66 ± 0.01 | 12.60 ± 0.03 | 397 ± 1            | 0.2%  | 96.73%        |
| `burn-cpu`     | 20.04 ± 0.07 | 20.61 ± 1.07 | 243 ± 12           | 5.2%  | 96.78%        |
| `node-wasm`    | 22.48 ± 0.07 | 22.30 ± 0.04 | 224 ± 0            | 0.2%  | 96.78%        |

## Findings

1. **For DISCO's current MNIST model, every Burn browser backend is close to TF.js.** Burn on WebGPU is 8% slower than TF.js (1875 against 2048 images/s), and Burn on the CPU 10% slower (1833) on a single thread.
2. **On the larger model, WebGPU is Burn's best browser backend.** It's twice as fast as Burn on the CPU (502 against 243 images/s), and 17% slower than TF.js on WebGL (603). On the CPU, Burn slows down by 7.5× per image when the compute grows 13×, against 3.7× on WebGPU and 3.4× for TF.js.
3. **Running in the browser still costs WebGPU 1.8× (large model) to 3× (small model)** compared to the native Metal backend. The cost is per GPU operation, not per image, so it weighs less on larger models.
4. **In Node.js, the WebAssembly build is 8–10% slower than in the browser** (1656 against 1833 images/s on the small model, 224 against 243 on the large one). It's the same file, so the difference comes from the JavaScript engines, probably because Node.js 22 ships an older V8 than the browser.
5. **A native build is 1.6× (small) to 1.8× (large) faster than WebAssembly in Node.js on one thread, and 4.1× to 5.1× faster on 8 threads.** Natively, 8 threads are 2.6–2.9× faster than one.
6. **Natively, the 8-core CPU beats the M2's GPU on both models.** At batch size 64, these models don't keep the GPU busy. GPU backends need larger models or batches to pay off.
7. **Download size:** the browser build including WebGPU support is 32 MB of WebAssembly, against 1.5 MB for TF.js (`tf.min.js`). A CPU-only build is 3.6 MB.

### WebGPU and WebAssembly static constructors

A first run of this benchmark measured Burn on WebGPU 5× slower than TF.js on the small model. The cause was in how the WebAssembly file was linked, not in WebGPU or in the GPU kernels.

CubeCL, the GPU layer under Burn, registers about 4,900 static constructors through the [`inventory`](https://docs.rs/inventory/0.3.25/inventory/#webassembly-and-constructors) crate. The WebAssembly linker guessed that the module would be called only once, and made every exported function run all the constructors before anything else. These exports include `__externref_table_alloc` and `__wbindgen_malloc`, which the JavaScript glue that `wasm-bindgen` generates calls whenever a WebGPU object or a buffer crosses into WebAssembly, several times per GPU operation. A training step launches about 190 GPU operations, so all the constructors ran hundreds of times per batch, and half of the training time went to them. The CPU build crosses into WebAssembly much less often, so it wasn't affected.

The fix is to run the constructors once, from a function that `wasm-bindgen` calls when the module loads ([`src/lib.rs`](../benchmarks/burn-tfjs/src/lib.rs)). Calling them from an exported function stops the linker from adding them to every export. It made Burn on WebGPU 4.9× faster on the small model and 2.2× faster on the large one, with identical accuracy. **DISCO's own WebAssembly package needs the same fix.** To check a build, look for exports whose names end with `command_export` in the `.wasm` file: there should be none.

## Implications for the transition

- Burn in the browser is viable for DISCO's small models, at roughly TF.js speed, on WebGPU or on the CPU.
- For larger models (CIFAR-10, GPT), WebGPU is the backend to use. It's within 20% of TF.js on WebGL here. Machines without WebGPU fall back to the CPU, which is 2.5× slower than TF.js on the large model, unless multithreading is enabled.
- The size of the WebGPU build has to come down before shipping it to users.
- For the CLI and server, WebAssembly in Node.js trains at 55–65% of the native single-threaded speed, and a native build with all cores is 4–5× faster.
- These numbers are without Burn's kernel fusion and autotuning, which the benchmark leaves disabled. They reduce the number of GPU operations per step, which is where WebGPU in the browser spends its time, so they may change the WebGPU numbers. Enable them before deciding against WebGPU.

## Limitations

- One machine (Apple M2) and one browser engine (Chromium). Results on discrete GPUs, Windows or Linux, Firefox and Safari may differ, especially for WebGPU.
- Two epochs on a subset, small batch size, and small models compared to modern networks. Larger models and batches would favor the GPU backends.
- Burn's kernel fusion and autotuning are disabled, on every backend.
- TF.js's WASM, CPU and Node.js backends weren't measured.
- WebAssembly ran on a single thread in the browser and in Node.js. Node.js can run multithreaded WebAssembly without cross-origin isolation, which would narrow its gap with the native build, but that wasn't measured.

## Setup

### Hardware and software

|         |                                                                                                                      |
| ------- | -------------------------------------------------------------------------------------------------------------------- |
| Machine | Apple M2 (8 cores: 4 performance, 4 efficiency), 16 GB, macOS                                                        |
| Browser | Chromium-based in-app browser of the Claude desktop app; WebGL and WebGPU both run on the M2 GPU through ANGLE/Metal |
| Node.js | 22.21.0 (the version in `.nvmrc`), which has no WebGPU                                                               |
| TF.js   | 4.22.0 (the version DISCO uses), WebGL backend                                                                       |
| Burn    | 0.22.1 with the `flex` CPU backend (SIMD enabled) and the `wgpu` GPU backend, without fusion and autotune            |
| Rust    | 1.97.1                                                                                                               |

Native and browser runs never overlapped.

### Models

Both models take 28×28 grayscale images, use ReLU activations, dropout 0.25, softmax cross-entropy, Adam (learning rate 1e-3, ε = 1e-7) and glorot-uniform initialization, identically on both frameworks.

| Model | Architecture                                                                                | Parameters | Compute per image |
| ----- | ------------------------------------------------------------------------------------------- | ---------- | ----------------- |
| Small | DISCO's MNIST model: conv 5×5 (8) → conv 5×5 (16) → max-pool → dense 32 → dense 10          | ~55k       | 1×                |
| Large | conv 3×3 (32) → conv 3×3 (64) → max-pool → conv 3×3 (128) → max-pool → dense 256 → dense 10 | ~0.9M      | ~13×              |

### Data and protocol

- MNIST, batch size 64. Each run trains 2 epochs on the first 10,000 training images (small model) or 5,000 (large model), then measures accuracy on the full 10,000 test images after each epoch. The training subsets keep the whole benchmark under 20 minutes.
- **The reported time is the second epoch**, so it excludes warm-up such as shader compilation. Throughput is training images per second in that epoch.
- Every configuration ran **3 times**. Repetitions were interleaved (all configurations once, then again) so that slow drift on the machine affects every configuration equally. The tables show mean ± standard deviation, and CV (coefficient of variation) is the standard deviation divided by the mean.
- In the browser, each run uses a fresh Web Worker, as DISCO would. In Node.js, each run is a fresh process. Loss and accuracy are read back after every batch on both frameworks, mirroring what TF.js's `fit` does.
- The browser and Node.js run the same WebAssembly file.
- Burn runs are seeded and therefore deterministic. TF.js runs aren't seeded, so their accuracy varies slightly between repetitions.

### Configurations

| Name           | Framework | Where   | Backend                                   |
| -------------- | --------- | ------- | ----------------------------------------- |
| `tfjs-webgl`   | TF.js     | Browser | WebGL (GPU)                               |
| `burn-cpu`     | Burn      | Browser | CPU, WebAssembly with SIMD, single thread |
| `burn-webgpu`  | Burn      | Browser | WebGPU (GPU)                              |
| `node-wasm`    | Burn      | Node.js | CPU, WebAssembly with SIMD, single thread |
| `native-cpu1`  | Burn      | Native  | CPU, 1 thread                             |
| `native-cpu8`  | Burn      | Native  | CPU, 8 threads                            |
| `native-metal` | Burn      | Native  | GPU through Metal                         |

The browser configurations are what DISCO's webapp would run. `node-wasm` is what the CLI and server would run if they used the browser's WebAssembly build. The native configurations stand for a native build for the CLI and server.

## Reproducing

The code is in [benchmarks/burn-tfjs](../benchmarks/burn-tfjs), together with the raw results of the run reported here. It contains:

- a Rust crate with the Burn models, the training loop and a WebAssembly entry point (built with `wasm-bindgen`);
- a Node.js runner for the WebAssembly build;
- a script that runs the native and Node.js configurations;
- a browser page that runs the browser configurations sequentially in Web Workers;
- a script that aggregates the results into the tables above.

Its [README](../benchmarks/burn-tfjs/README.md) explains how to build and run it.
