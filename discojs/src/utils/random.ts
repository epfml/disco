// `crypto.getRandomValues` throws when asked for more than 65536 bytes at once
const WORDS = new Uint32Array(65536 / Uint32Array.BYTES_PER_ELEMENT);

// Maps a 32-bit word `w` to `(w + 0.5) * TO_UNIT`, in the open interval (0, 1).
// The half offset excludes 0, whose logarithm Box–Muller would take.
const TO_UNIT = 2 ** -32;

/**
 * Fills the shared buffer with at most `count` words from the platform's
 * cryptographic source and returns the filled part.
 *
 * Callers loop over the words themselves: a callback per value made drawing
 * uniforms about 8× slower.
 */
function randomWords(count: number): Uint32Array {
  return crypto.getRandomValues(
    WORDS.subarray(0, Math.min(WORDS.length, count)),
  );
}

/** Draws `size` values uniformly in [min, max] from a cryptographic source. */
export function randomUniform(
  size: number,
  min: number,
  max: number,
): Float32Array {
  const ret = new Float32Array(size);
  const scale = (max - min) * TO_UNIT;
  for (let start = 0; start < size; start += WORDS.length) {
    const words = randomWords(size - start);
    for (let i = 0; i < words.length; i++)
      ret[start + i] = min + (words[i] + 0.5) * scale;
  }
  return ret;
}

/**
 * Draws `size` values from a centered normal distribution from a cryptographic source.
 * Based on the Box-Muller algorithm: https://en.wikipedia.org/wiki/Box%E2%80%93Muller_transform
 *
 * Uniforms have 32 bits, so samples are bounded by about 6.7 standard deviations.
 */
export function randomNormal(size: number, std: number): Float32Array {
  const ret = new Float32Array(size);
  for (let start = 0; start < size; start += WORDS.length) {
    // Box–Muller takes words in pairs: round an odd remainder up. As the
    // buffer length is even, no pair straddles two chunks.
    const remaining = size - start;
    const words = randomWords(remaining + (remaining % 2));
    for (let i = 0; i < words.length; i += 2) {
      // Box–Muller turns each pair of uniforms into two independent normals
      const radius = std * Math.sqrt(-2 * Math.log((words[i] + 0.5) * TO_UNIT));
      const angle = 2 * Math.PI * (words[i + 1] + 0.5) * TO_UNIT;
      ret[start + i] = radius * Math.cos(angle);
      if (i + 1 < remaining) ret[start + i + 1] = radius * Math.sin(angle);
    }
  }
  return ret;
}
