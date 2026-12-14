const load = async (f) =>
  new Uint8Array(await (await fetch(`data/${f}`)).arrayBuffer());

onmessage = async ({
  data: { epochs, pkg, gpu, syncEveryBatch, large, trainN },
}) => {
  const { default: init, WebTrainer } = await import(`./${pkg}/burn_mnist.js`);
  await init();
  const files = [
    "train-images-idx3-ubyte",
    "train-labels-idx1-ubyte",
    "t10k-images-idx3-ubyte",
    "t10k-labels-idx1-ubyte",
  ];
  const [tx, ty, vx, vy] = await Promise.all(files.map(load));
  const trainer = await WebTrainer.create(
    tx,
    ty,
    vx,
    vy,
    42n,
    64,
    gpu,
    large,
    trainN,
  );
  postMessage({
    info: `Burn 0.22.1, ${gpu ? "WebGPU" : "flex CPU, single thread"}, wasm32, ${pkg}, metrics read ${syncEveryBatch ? "every batch" : "once per epoch"}`,
  });
  for (let epoch = 1; epoch <= epochs; epoch++) {
    const start = performance.now();
    const [loss, trainAcc] = await trainer.train_epoch(syncEveryBatch);
    const seconds = (performance.now() - start) / 1000;
    postMessage({
      epoch,
      seconds,
      loss,
      train_acc: trainAcc,
      test_acc: await trainer.test_accuracy(),
    });
  }
  postMessage({ done: true });
};
