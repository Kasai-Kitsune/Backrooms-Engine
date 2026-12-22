// Deterministic hashing and pseudo-random numbers. No Math.random anywhere in the engine.

export function mix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Hash any list of numbers and strings into one unsigned 32-bit integer. */
export function hashParts(...parts: Array<number | string>): number {
  let h = 0x9e3779b9;
  for (const part of parts) {
    if (typeof part === 'number') {
      const v = Math.floor(part) | 0;
      h = mix32((h ^ 0x85ebca6b) + Math.imul(v, 0xc2b2ae35));
      h = mix32(h ^ (h >>> 15));
    } else {
      h = mix32(h ^ fnv1a(part));
    }
  }
  return h >>> 0;
}

/** Deterministic float in [0, 1). */
export function hashNorm(...parts: Array<number | string>): number {
  return hashParts(...parts) / 4294967296;
}

export function hashString(text: string): number {
  return fnv1a(text);
}

/** Resolve a user supplied seed (number or text) to a 32-bit integer. */
export function resolveSeed(seed: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) return hashParts('number', Math.trunc(seed));
  return hashParts('text', String(seed));
}

/** Small fast deterministic PRNG (mulberry32). */
export class Rng {
  state: number;

  constructor(seed: number) {
    this.state = (seed >>> 0) || 0x1a2b3c4d;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(lo: number, hi: number): number {
    if (hi <= lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  float(lo: number, hi: number): number {
    return lo + this.next() * (hi - lo);
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  sign(): number {
    return this.next() < 0.5 ? 1 : -1;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }

  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }

  weighted<T>(items: readonly T[], weightOf: (item: T) => number): T | null {
    let total = 0;
    for (const it of items) {
      const w = weightOf(it);
      if (w > 0) total += w;
    }
    if (total <= 0) return null;
    let roll = this.next() * total;
    for (const it of items) {
      const w = weightOf(it);
      if (w <= 0) continue;
      roll -= w;
      if (roll < 0) return it;
    }
    for (let i = items.length - 1; i >= 0; i--) if (weightOf(items[i]) > 0) return items[i];
    return null;
  }
}

export function makeRng(seed: number): Rng {
  return new Rng(seed);
}

export function subSeed(base: number, ...labels: Array<string | number>): number {
  return hashParts(base, ...labels);
}

/** Stochastic rounding: 2.3 -> 2 most of the time, 3 some of the time. */
export function stochasticRound(rng: Rng, value: number): number {
  if (value <= 0) return 0;
  const lo = Math.floor(value);
  return rng.next() < value - lo ? lo + 1 : lo;
}
