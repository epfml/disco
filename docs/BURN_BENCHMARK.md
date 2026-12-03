# TF.js vs Burn training benchmark

This benchmark compares training speed of the same convolutional networks on TensorFlow.js and on [Burn](https://burn.dev), in the browser and natively. It supports the decision described in [BURN_TRANSITION.md](./BURN_TRANSITION.md) and runs outside of DISCO: no networking, no aggregation, only local training.

## Questions

1. How fast is Burn in the browser compared to TF.js on WebGL, which DISCO uses today?
2. Which Burn browser backend is faster: CPU (WebAssembly) or WebGPU?
3. Does the answer change for a model that benefits more from a GPU?
4. How much does running in the browser cost compared to running natively (for the server and CLI)?

## Setup

### Hardware and software

|         |                                                                                                                      |
| ------- | -------------------------------------------------------------------------------------------------------------------- |
| Machine | Apple M2 (8 cores: 4 performance, 4 efficiency), 16 GB, macOS                                                        |
| Browser | Chromium-based in-app browser of the Claude desktop app; WebGL and WebGPU both run on the M2 GPU through ANGLE/Metal |
| TF.js   | 4.22.0 (the version DISCO uses), WebGL backend                                                                       |
| Burn    | 0.22.1 with the `flex` CPU backend (SIMD enabled) and the `wgpu` GPU backend                                         |
| Rust    | 1.97.1                                                                                                               |

Nothing else was running on the machine. Native and browser runs never overlapped.

### Models

Both models take 28×28 grayscale images, use ReLU activations, dropout 0.25, softmax cross-entropy, Adam (learning rate 1e-3, ε = 1e-7) and glorot-uniform initialization, identically on both frameworks.

| Model | Architecture                                                                                | Parameters | Compute per image |
| ----- | ------------------------------------------------------------------------------------------- | ---------- | ----------------- |
| Small | DISCO's MNIST model: conv 5×5 (8) → conv 5×5 (16) → max-pool → dense 32 → dense 10          | ~55k       | 1×                |
| Large | conv 3×3 (32) → conv 3×3 (64) → max-pool → conv 3×3 (128) → max-pool → dense 256 → dense 10 | ~0.9M      | ~13×              |

### Data and protocol

- MNIST, batch size 64. Each run trains 2 epochs on the first 10,000 training images (small model) or 5,000 (large model), then measures accuracy on the full 10,000 test images after each epoch. The training subsets keep the whole benchmark under one hour.
- **The reported time is the second epoch**, so it excludes warm-up such as shader compilation. Throughput is training images per second in that epoch.
- Every configuration ran **3 times**. Repetitions were interleaved (all configurations once, then again) so that slow drift on the machine affects every configuration equally. The tables show mean ± standard deviation, and CV (coefficient of variation) is the standard deviation divided by the mean.
- In the browser, each run uses a fresh Web Worker, as DISCO would. Loss and accuracy are read back after every batch on both frameworks, mirroring what TF.js's `fit` does.
- Burn runs are seeded and therefore deterministic. TF.js runs aren't seeded, so their accuracy varies slightly between repetitions.

### Configurations

| Name           | Framework | Where   | Backend                                   |
| -------------- | --------- | ------- | ----------------------------------------- |
| `tfjs-webgl`   | TF.js     | Browser | WebGL (GPU)                               |
| `burn-cpu`     | Burn      | Browser | CPU, WebAssembly with SIMD, single thread |
| `burn-webgpu`  | Burn      | Browser | WebGPU (GPU)                              |
| `native-cpu1`  | Burn      | Native  | CPU, 1 thread                             |
| `native-cpu8`  | Burn      | Native  | CPU, 8 threads                            |
| `native-metal` | Burn      | Native  | GPU through Metal                         |

The browser configurations are what DISCO's webapp would run. The native configurations stand for the server and the CLI.

## Results

Running everything took about 18 minutes: 5 minutes native and 13 minutes in the browser.

### Small model (DISCO's MNIST model, 10,000 training images per epoch)

| Configuration  | Epoch 1 (s)  | Epoch 2 (s)  | Throughput (img/s) | CV   | Test accuracy |
| -------------- | ------------ | ------------ | ------------------ | ---- | ------------- |
| `tfjs-webgl`   | 7.09 ± 2.90  | 4.84 ± 0.06  | **2065** ± 25      | 1.2% | 95.73% ± 0.42 |
| `burn-cpu`     | 5.57 ± 0.03  | 5.43 ± 0.01  | **1842** ± 4       | 0.2% | 94.19%        |
| `burn-webgpu`  | 30.40 ± 0.58 | 26.28 ± 0.30 | **381** ± 4        | 1.1% | 95.32%        |
| `native-cpu1`  | 3.87 ± 0.06  | 3.86 ± 0.14  | 2593 ± 91          | 3.6% | 94.27%        |
| `native-cpu8`  | 1.53 ± 0.08  | 1.57 ± 0.11  | 6403 ± 426         | 6.9% | 94.27%        |
| `native-metal` | 2.08 ± 0.18  | 1.80 ± 0.07  | 5561 ± 220         | 4.0% | 95.32%        |

### Large model (~13× the compute, 5,000 training images per epoch)

| Configuration  | Epoch 1 (s)  | Epoch 2 (s)  | Throughput (img/s) | CV   | Test accuracy |
| -------------- | ------------ | ------------ | ------------------ | ---- | ------------- |
| `tfjs-webgl`   | 14.57 ± 9.48 | 8.35 ± 0.02  | **599** ± 1        | 0.2% | 96.47% ± 0.41 |
| `burn-cpu`     | 19.93 ± 0.13 | 19.77 ± 0.17 | **253** ± 2        | 0.9% | 96.78%        |
| `burn-webgpu`  | 25.19 ± 0.53 | 21.92 ± 0.66 | **228** ± 7        | 3.0% | 96.84%        |
| `native-cpu1`  | 13.11 ± 0.64 | 12.91 ± 0.47 | 388 ± 14           | 3.6% | 96.73%        |
| `native-cpu8`  | 4.38 ± 0.45  | 4.18 ± 0.11  | 1198 ± 32          | 2.6% | 96.73%        |
| `native-metal` | 6.14 ± 0.47  | 5.64 ± 0.01  | 886 ± 1            | 0.1% | 96.84%        |

### Robustness

The measurements are stable: the second-epoch time varies by at most 3% across repetitions in the browser, and by at most 7% natively. The only large spread is TF.js's first epoch. The first TF.js run of the session spent extra time compiling WebGL shaders (10.4 s instead of about 5.4 s for the small model, 25.5 s instead of about 9 s for the large one). Later runs reused the compiled shaders. This is why the second epoch is the reported metric.

### Accuracy

Accuracy is a sanity check here, not a target: two epochs on a training subset don't converge. Both frameworks reach comparable accuracy on both models, so the Burn implementation trains correctly. Burn's CPU and GPU backends draw different random numbers (initialization, dropout), so their accuracies differ slightly from each other even though each is deterministic.

## Findings

1. **For DISCO's current MNIST model, Burn on the CPU in the browser is close to TF.js:** 11% slower (1842 against 2065 images/s) on a single thread, against TF.js using the GPU.
2. **Burn's WebGPU backend is the slowest browser option today.** It's 5.4× slower than TF.js on the small model. The native GPU backend runs the same code 15× faster than the browser does, so the cost comes from executing GPU work through the browser (WebAssembly, JavaScript and the browser's WebGPU process), not from Burn's GPU kernels.
3. **WebGPU's disadvantage shrinks as the model grows.** With 13× more compute per image, Burn WebGPU slows down by only 1.7× per image, against 7.3× for Burn on the CPU. On the large model, WebGPU nearly catches up with the CPU (228 against 253 images/s). Both are still 2.4–2.6× slower than TF.js on WebGL, which handles larger models much better than Burn does in the browser today.
4. **Multithreading matters most for Burn on the CPU.** Natively, 8 threads are 2.5–3.1× faster than 1 thread. The browser build is limited to 1 thread unless the site is served with cross-origin isolation headers.
5. **Natively, the 8-core CPU beats the M2's GPU on both models.** At batch size 64, these models don't keep the GPU busy. GPU backends need larger models or batches to pay off.
6. **Running in the browser costs Burn on the CPU about 1.4× (small) to 1.5× (large)** compared to native on one thread.
7. **Download size:** the browser build including WebGPU support is 32 MB of WebAssembly, against 1.5 MB for TF.js (`tf.min.js`). A CPU-only build is 3.6 MB.

## Implications for the transition

- A CPU-first browser backend for Burn is viable for DISCO's small models, at roughly TF.js speed, especially if multithreading is enabled.
- Larger models (CIFAR-10, GPT) are where TF.js's WebGL backend currently wins clearly. Burn's WebGPU path needs to get faster before those tasks move. Track Burn's WebGPU improvements and rerun this benchmark before porting them.
- The size of the WebGPU build has to come down before shipping it to users.
- On the server and CLI, native Burn is fast on the CPU alone, so a native build is worthwhile there.

## Limitations

- One machine (Apple M2) and one browser engine (Chromium). Results on discrete GPUs, Windows or Linux, Firefox and Safari may differ, especially for WebGPU.
- Two epochs on a subset, small batch size, and small models compared to modern networks. Larger models and batches would favor the GPU backends.
- TF.js's WASM and CPU backends weren't measured.
- WebGPU was profiled only enough to rule out the cost of reading results back. In an earlier run, reading them back once per epoch instead of after every batch didn't change the browser timing.

## Reproducing

The code is in [benchmarks/burn-tfjs](../benchmarks/burn-tfjs), together with the raw results of the run reported here. It contains:

- a Rust crate with the Burn models, the training loop and a WebAssembly entry point (built with `wasm-bindgen`);
- a native suite script that runs the native configurations;
- a browser page that runs the browser configurations sequentially in Web Workers;
- a script that aggregates the results into the tables above.

Its [README](../benchmarks/burn-tfjs/README.md) explains how to build and run it.
