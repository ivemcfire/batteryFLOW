/** Repeatable pseudo-random value in 0..1 for a given integer. */
export function noise(n: number) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 0xffffffff;
}

/** Noise that changes smoothly, with one independent value per `period`. */
export function smooth(at: number, period: number, seed: number) {
  const x = at / period;
  const i = Math.floor(x);
  const f = x - i;
  return noise(i + seed) * (1 - f) + noise(i + 1 + seed) * f;
}
