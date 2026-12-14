use std::{env, fs, time::Instant};

use burn::prelude::Device;
use burn_mnist::{Trainer, from_idx};

fn main() {
    let dir = env::args().nth(1).expect("usage: burn-mnist <data dir> [epochs]");
    let epochs: usize = env::args().nth(2).map_or(2, |e| e.parse().unwrap());
    let read = |f: &str| fs::read(format!("{dir}/{f}")).unwrap();
    let train = from_idx(&read("train-images-idx3-ubyte"), &read("train-labels-idx1-ubyte"), env::var("TRAIN_N").map_or(usize::MAX, |n| n.parse().unwrap()));
    let test = from_idx(&read("t10k-images-idx3-ubyte"), &read("t10k-labels-idx1-ubyte"), usize::MAX);

    let device = match env::var("DEVICE").as_deref() {
        #[cfg(feature = "gpu")]
        Ok("gpu") => Device::wgpu_options().init().expect("wgpu init failed"),
        _ => Device::flex(),
    };
    let mut trainer = Trainer::new(device, 42, 64, env::var("MODEL").as_deref() == Ok("large"));
    for epoch in 1..=epochs {
        let start = Instant::now();
        let r = pollster::block_on(trainer.train_epoch(&train, env::var("SYNC").as_deref() != Ok("epoch")));
        let secs = start.elapsed().as_secs_f64();
        let acc = pollster::block_on(trainer.test_accuracy(&test));
        println!(
            "{{\"epoch\":{epoch},\"seconds\":{secs:.2},\"loss\":{:.4},\"train_acc\":{:.4},\"test_acc\":{acc:.4}}}",
            r.loss, r.train_acc
        );
    }
}
