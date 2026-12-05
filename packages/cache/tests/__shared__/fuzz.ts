/**
 * Waits up to `max` milliseconds, rounded down to whole ones, since timers
 * round fractions to the same delay. Zero yields only a microtask.
 */
export function sleep(max: number): Promise<unknown> {
  const ms = Math.floor(max)
  return ms === 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A seeded random source, so a failing round can be replayed by its seed.
 */
export function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
