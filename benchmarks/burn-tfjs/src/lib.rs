//! Same CNN as DISCO's MNIST task (discojs/src/models/implementations/MNISTClassifierModel.ts),
//! but with 1 input channel instead of 3. Trained on Burn's `flex` CPU backend.
use burn::{
    module::Module,
    nn::{
        Dropout, DropoutConfig, Initializer, Linear, LinearConfig, Relu,
        conv::{Conv2d, Conv2dConfig},
        loss::CrossEntropyLoss,
        pool::{MaxPool2d, MaxPool2dConfig},
    },
    optim::{AdamConfig, GradientsParams, ModuleOptimizer},
    prelude::*,
};

#[derive(Module, Debug)]
pub struct Cnn {
    conv1: Conv2d,
    conv2: Conv2d,
    /// Only in the large model
    conv3: Option<Conv2d>,
    pool: MaxPool2d,
    dropout: Dropout,
    dense1: Linear,
    dense2: Linear,
    relu: Relu,
    #[module(skip)]
    flat: usize,
}

impl Cnn {
    /// `large`: wider 3-conv CNN (~13x the FLOPs) instead of DISCO's MNIST model
    fn new(device: &Device, large: bool) -> Self {
        // tfjs defaults: glorot uniform kernels, zero biases
        let init = Initializer::XavierUniform { gain: 1.0 };
        let conv = |i, o, k| Conv2dConfig::new([i, o], [k, k]).with_initializer(init.clone()).init(device);
        let dense = |i, o| LinearConfig::new(i, o).with_initializer(init.clone()).init(device);
        let (conv1, conv2, conv3, flat, hidden) = if large {
            (conv(1, 32, 3), conv(32, 64, 3), Some(conv(64, 128, 3)), 128 * 5 * 5, 256)
        } else {
            (conv(1, 8, 5), conv(8, 16, 5), None, 16 * 10 * 10, 32)
        };
        Self {
            conv1,
            conv2,
            conv3,
            pool: MaxPool2dConfig::new([2, 2]).with_strides([2, 2]).init(),
            dropout: DropoutConfig::new(0.25).init(),
            dense1: dense(flat, hidden),
            dense2: dense(hidden, 10),
            relu: Relu::new(),
            flat,
        }
    }

    /// images: [batch, 1, 28, 28] -> logits [batch, 10]
    fn forward(&self, x: Tensor<4>) -> Tensor<2> {
        let batch = x.dims()[0];
        let x = self.relu.forward(self.conv1.forward(x));
        let x = self.relu.forward(self.conv2.forward(x));
        let mut x = self.pool.forward(x);
        if let Some(conv3) = &self.conv3 {
            x = self.pool.forward(self.relu.forward(conv3.forward(x)));
        }
        let x = self.dropout.forward(x).reshape([batch, self.flat]);
        let x = self.dropout.forward(self.relu.forward(self.dense1.forward(x)));
        self.dense2.forward(x)
    }
}

/// MNIST in memory: images as raw bytes (N * 784), labels as bytes (N).
pub struct Split {
    pub images: Vec<u8>,
    pub labels: Vec<u8>,
}

impl Split {
    pub fn len(&self) -> usize {
        self.labels.len()
    }

    fn batch(&self, idx: &[usize], device: &Device) -> (Tensor<4>, Tensor<1, Int>) {
        let mut px = Vec::with_capacity(idx.len() * 784);
        let mut ys = Vec::with_capacity(idx.len());
        for &i in idx {
            px.extend(self.images[i * 784..(i + 1) * 784].iter().map(|&p| p as f32 / 255.0));
            ys.push(self.labels[i] as i64);
        }
        let x = Tensor::<1>::from_data(TensorData::new(px, [idx.len() * 784]), device)
            .reshape([idx.len(), 1, 28, 28]);
        let y = Tensor::<1, Int>::from_data(TensorData::new(ys, [idx.len()]), device);
        (x, y)
    }
}

pub struct Trainer {
    model: Cnn,
    optim: ModuleOptimizer,
    device: Device,
    /// Same device without autodiff, for evaluation
    base: Device,
    rng: u64,
    pub batch_size: usize,
}

pub struct EpochResult {
    pub loss: f32,
    pub train_acc: f32,
}

impl Trainer {
    pub fn new(base: Device, seed: u64, batch_size: usize, large: bool) -> Self {
        let device = base.clone().autodiff();
        device.seed(seed);
        Self {
            model: Cnn::new(&device, large),
            // Same as tfjs `optimizer: "adam"`: lr 1e-3, beta 0.9/0.999, epsilon 1e-7
            optim: AdamConfig::new().with_epsilon(1e-7).init(),
            device,
            base,
            rng: seed,
            batch_size,
        }
    }

    fn shuffled(&mut self, n: usize) -> Vec<usize> {
        let mut idx: Vec<usize> = (0..n).collect();
        for i in (1..n).rev() {
            // xorshift64: no extra rand dependency for the wasm build
            self.rng ^= self.rng << 13;
            self.rng ^= self.rng >> 7;
            self.rng ^= self.rng << 17;
            idx.swap(i, (self.rng % (i as u64 + 1)) as usize);
        }
        idx
    }

    // Async readbacks: WebGPU in the browser panics on synchronous reads.
    // `sync_every_batch` reads loss/accuracy after each batch like tfjs fit; otherwise
    // they are summed on the device and read once per epoch.
    pub async fn train_epoch(&mut self, data: &Split, sync_every_batch: bool) -> EpochResult {
        let idx = self.shuffled(data.len());
        let (mut loss_sum, mut correct, mut seen) = (0f64, 0usize, 0usize);
        let mut loss_acc = Tensor::<1>::zeros([1], &self.base);
        let mut correct_acc = Tensor::<1, Int>::zeros([1], &self.base);
        for chunk in idx.chunks(self.batch_size) {
            let (x, y) = data.batch(chunk, &self.device);
            let logits = self.model.forward(x);
            let loss = CrossEntropyLoss::new(None, &self.device).forward(logits.clone(), y.clone());
            let batch_correct = logits.argmax(1).squeeze_dim::<1>(1).equal(y).int().sum().inner();
            let batch_loss = loss.clone().inner() * chunk.len() as f32;
            if sync_every_batch {
                loss_sum += batch_loss.into_scalar_async::<f32>().await.unwrap() as f64;
                correct += batch_correct.into_scalar_async::<i64>().await.unwrap() as usize;
            } else {
                loss_acc = loss_acc + batch_loss;
                correct_acc = correct_acc + batch_correct;
            }
            seen += chunk.len();
            let grads = GradientsParams::from_grads(loss.backward(), &self.model);
            self.model = self.optim.step(1e-3, self.model.clone(), grads);
        }
        if !sync_every_batch {
            loss_sum = loss_acc.into_scalar_async::<f32>().await.unwrap() as f64;
            correct = correct_acc.into_scalar_async::<i64>().await.unwrap() as usize;
        }
        EpochResult { loss: (loss_sum / seen as f64) as f32, train_acc: correct as f32 / seen as f32 }
    }

    pub async fn test_accuracy(&self, data: &Split) -> f32 {
        let model = self.model.valid();
        let idx: Vec<usize> = (0..data.len()).collect();
        let mut correct = 0usize;
        for chunk in idx.chunks(1000) {
            let (x, y) = data.batch(chunk, &self.base);
            correct += model.forward(x).argmax(1).squeeze_dim::<1>(1).equal(y).int().sum().into_scalar_async::<i64>().await.unwrap() as usize;
        }
        correct as f32 / data.len() as f32
    }
}

/// Strip IDX headers (16 bytes for images, 8 for labels).
/// Keeps the first `n` examples.
pub fn from_idx(images: &[u8], labels: &[u8], n: usize) -> Split {
    let n = n.min(labels.len() - 8);
    Split { images: images[16..16 + n * 784].to_vec(), labels: labels[8..8 + n].to_vec() }
}

#[cfg(target_arch = "wasm32")]
mod web {
    use super::*;
    use wasm_bindgen::prelude::*;

    unsafe extern "C" {
        fn __wasm_call_ctors();
    }

    /// Runs the static constructors (CubeCL registers ~5k through `inventory`) once at load.
    /// Calling `__wasm_call_ctors` from an export stops wasm-ld from treating the module as a
    /// "command" and re-running every constructor at the top of every export, including the
    /// `__externref_table_alloc` that wasm-bindgen calls for each WebGPU object.
    /// See https://docs.rs/inventory/0.3.25/inventory/#webassembly-and-constructors
    #[wasm_bindgen(start)]
    fn start() {
        unsafe { __wasm_call_ctors() }
    }

    #[wasm_bindgen]
    pub struct WebTrainer {
        trainer: Trainer,
        train: Split,
        test: Split,
    }

    #[wasm_bindgen]
    impl WebTrainer {
        /// `gpu`: train on WebGPU instead of the flex CPU backend
        pub async fn create(train_x: Vec<u8>, train_y: Vec<u8>, test_x: Vec<u8>, test_y: Vec<u8>, seed: u64, batch_size: usize, gpu: bool, large: bool, train_n: usize) -> WebTrainer {
            console_error_panic_hook::set_once();
            let device = if gpu {
                #[cfg(feature = "gpu")]
                { Device::wgpu_options().init_async().await.expect("WebGPU init failed") }
                #[cfg(not(feature = "gpu"))]
                panic!("built without the gpu feature")
            } else {
                Device::flex()
            };
            WebTrainer { trainer: Trainer::new(device, seed, batch_size, large), train: from_idx(&train_x, &train_y, train_n), test: from_idx(&test_x, &test_y, usize::MAX) }
        }

        /// Returns [loss, train accuracy]
        pub async fn train_epoch(&mut self, sync_every_batch: bool) -> Vec<f32> {
            let r = self.trainer.train_epoch(&self.train, sync_every_batch).await;
            vec![r.loss, r.train_acc]
        }

        pub async fn test_accuracy(&self) -> f32 {
            self.trainer.test_accuracy(&self.test).await
        }
    }
}
