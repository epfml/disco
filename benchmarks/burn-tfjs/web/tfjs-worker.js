importScripts("tf.min.js");

const load = async (f) =>
  new Uint8Array(await (await fetch(`data/${f}`)).arrayBuffer());

function toTensors(images, labels, n = Infinity) {
  const count = Math.min(n, labels.length - 8);
  const px = images.subarray(16, 16 + count * 784),
    ys = labels.subarray(8, 8 + count);
  return tf.tidy(() => [
    tf.tensor4d(
      Float32Array.from(px, (p) => p / 255),
      [ys.length, 28, 28, 1],
    ),
    tf.oneHot(tf.tensor1d(ys, "int32"), 10),
  ]);
}

// Small: DISCO's MNISTClassifierModel with 1 input channel. Large: wider 3-conv CNN.
function model(large) {
  const m = tf.sequential();
  if (large) {
    m.add(
      tf.layers.conv2d({
        inputShape: [28, 28, 1],
        kernelSize: 3,
        filters: 32,
        activation: "relu",
      }),
    );
    m.add(tf.layers.conv2d({ kernelSize: 3, filters: 64, activation: "relu" }));
    m.add(tf.layers.maxPooling2d({ poolSize: 2, strides: 2 }));
    m.add(
      tf.layers.conv2d({ kernelSize: 3, filters: 128, activation: "relu" }),
    );
    m.add(tf.layers.maxPooling2d({ poolSize: 2, strides: 2 }));
  } else {
    m.add(
      tf.layers.conv2d({
        inputShape: [28, 28, 1],
        kernelSize: 5,
        filters: 8,
        activation: "relu",
      }),
    );
    m.add(tf.layers.conv2d({ kernelSize: 5, filters: 16, activation: "relu" }));
    m.add(tf.layers.maxPooling2d({ poolSize: 2, strides: 2 }));
  }
  m.add(tf.layers.dropout({ rate: 0.25 }));
  m.add(tf.layers.flatten());
  m.add(tf.layers.dense({ units: large ? 256 : 32, activation: "relu" }));
  m.add(tf.layers.dropout({ rate: 0.25 }));
  m.add(tf.layers.dense({ units: 10, activation: "softmax" }));
  m.compile({
    optimizer: "adam",
    loss: "categoricalCrossentropy",
    metrics: ["accuracy"],
  });
  return m;
}

onmessage = async ({ data: { epochs, backend, large, trainN } }) => {
  await tf.setBackend(backend);
  await tf.ready();
  const [trainX, trainY] = toTensors(
    await load("train-images-idx3-ubyte"),
    await load("train-labels-idx1-ubyte"),
    trainN,
  );
  const [testX, testY] = toTensors(
    await load("t10k-images-idx3-ubyte"),
    await load("t10k-labels-idx1-ubyte"),
  );
  const gl = backend === "webgl" ? tf.backend().gpgpu.gl : null;
  const renderer = gl
    ? gl.getParameter(
        gl.getExtension("WEBGL_debug_renderer_info")?.UNMASKED_RENDERER_WEBGL ??
          gl.RENDERER,
      )
    : backend;
  postMessage({
    info: `tfjs ${tf.version.tfjs}, backend ${tf.getBackend()}, ${renderer}`,
  });

  const m = model(large);
  for (let epoch = 1; epoch <= epochs; epoch++) {
    const start = performance.now();
    const { history } = await m.fit(trainX, trainY, {
      batchSize: 64,
      epochs: 1,
      shuffle: true,
      verbose: 0,
    });
    const seconds = (performance.now() - start) / 1000;
    const testAcc = tf.tidy(
      () =>
        m
          .predict(testX, { batchSize: 1000 })
          .argMax(1)
          .equal(testY.argMax(1))
          .mean()
          .dataSync()[0],
    );
    postMessage({
      epoch,
      seconds,
      loss: history.loss[0],
      train_acc: history.acc[0],
      test_acc: testAcc,
      tensors: tf.memory().numTensors,
    });
  }
  postMessage({ done: true });
};
