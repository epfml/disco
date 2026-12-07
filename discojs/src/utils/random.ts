// `crypto.getRandomValues` throws when asked for more than 65536 bytes at once
const RANDOM_CHUNK = new Uint32Array(65536 / Uint32Array.BYTES_PER_ELEMENT);

/**
 * Calls `fn` with `size` values drawn uniformly in the open interval (0, 1)
 * from the platform's cryptographic source.
 */
function forEachUniform(
  size: number,
  fn: (value: number, index: number) => void,
): void {
  for (let start = 0; start < size; start += RANDOM_CHUNK.length) {
    const chunk = crypto.getRandomValues(
      RANDOM_CHUNK.subarray(0, Math.min(RANDOM_CHUNK.length, size - start)),
    );
    // the half offset excludes 0, whose logarithm Box–Muller would take
    chunk.forEach((v, i) => fn((v + 0.5) / 2 ** 32, start + i));
  }
}

/** Draws `size` values uniformly in [min, max] from a cryptographic source. */
export function randomUniform(
  size: number,
  min: number,
  max: number,
): Float32Array {
  const ret = new Float32Array(size);
  forEachUniform(size, (u, i) => {
    ret[i] = min + (max - min) * u;
  });
  return ret;
}

/**
 * Draws `size` values from a centered normal distribution from a cryptographic source.
 *
 * Uniforms have 32 bits, so samples are bounded by about 6.7 standard deviations.
 */
export function randomNormal(size: number, std: number): Float32Array {
  const ret = new Float32Array(size);
  // Box–Muller turns each pair of uniforms into two independent normals
  let first = 0;
  forEachUniform(size + (size % 2), (u, i) => {
    if (i % 2 === 0) {
      first = u;
      return;
    }
    const radius = std * Math.sqrt(-2 * Math.log(first));
    const angle = 2 * Math.PI * u;
    ret[i - 1] = radius * Math.cos(angle);
    if (i < size) ret[i] = radius * Math.sin(angle);
  });
  return ret;
}
