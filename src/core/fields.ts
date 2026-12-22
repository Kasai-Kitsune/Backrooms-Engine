// Area layer: slow continuous noise fields computed from the world seed and coordinates alone.
// Two super-chunks that share a border sample the same world coordinates, so they always agree.
import { config, KIT_IDS, kits } from './data';
import { clamp, clamp01, lerp } from './geometry';
import { hashParts, hashNorm } from './rng';
import type { AreaSample, KitId, KitWeight } from './types';

function lattice(ix: number, iy: number, salt: number): number {
  return hashParts(salt, ix, iy) / 4294967296;
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Smooth value noise in [0, 1]. */
export function valueNoise2(x: number, y: number, salt: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fade(fx);
  const v = fade(fy);
  const a = lattice(ix, iy, salt);
  const b = lattice(ix + 1, iy, salt);
  const c = lattice(ix, iy + 1, salt);
  const d = lattice(ix + 1, iy + 1, salt);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

/** Fractal value noise in [0, 1]. */
export function fbm2(x: number, y: number, salt: number, octaves = 2, gain = 0.5): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let fx = x;
  let fy = y;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise2(fx, fy, (salt + Math.imul(o + 1, 0x9e37)) >>> 0);
    norm += amp;
    amp *= gain;
    fx = fx * 2.03 + 13.7;
    fy = fy * 2.03 - 7.1;
  }
  return sum / norm;
}

export interface EntryRef {
  x: number;
  y: number;
}

export function distToEntries(entries: readonly EntryRef[], x: number, y: number): number {
  let best = Infinity;
  for (const e of entries) {
    const dx = x - e.x;
    const dy = y - e.y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < best) best = d;
  }
  return best === Infinity ? 1e9 : best;
}

const KIT_INDEX: Record<KitId, number> = {
  common_backrooms: 0,
  office_retail: 1,
  service_industrial: 2,
  pool_rooms: 3,
  false_outside: 4,
};

export class AreaFields {
  readonly cfg = config.fields;
  private readonly salts: Record<string, number>;
  private readonly kitSalts: Record<KitId, number>;
  private readonly templateSalts: Record<KitId, number>;

  constructor(
    readonly worldSeed: number,
    private entries: EntryRef[] = [],
  ) {
    this.salts = {
      density: hashParts(worldSeed, 'field', 'density'),
      material: hashParts(worldSeed, 'field', 'material'),
      decay: hashParts(worldSeed, 'field', 'decay'),
      error: hashParts(worldSeed, 'field', 'error-budget'),
    };
    this.kitSalts = {} as Record<KitId, number>;
    this.templateSalts = {} as Record<KitId, number>;
    for (const id of KIT_IDS) {
      this.kitSalts[id] = hashParts(worldSeed, 'field', 'kit', id);
      this.templateSalts[id] = hashParts(worldSeed, 'field', 'template', id);
    }
  }

  setEntries(entries: EntryRef[]): void {
    this.entries = entries;
  }

  distEntry(wx: number, wy: number): number {
    return distToEntries(this.entries, wx, wy);
  }

  /** Raw continuous kit weights (biased, unnormalized). Highest weight wins. */
  kitWeights(wx: number, wy: number): KitWeight[] {
    const scale = this.cfg.kitScale;
    const raw: KitWeight[] = [];
    const dist = this.entries.length ? this.distEntry(wx, wy) : 1e9;
    // Near entry points the Common Backrooms kit wins more often, so copies stay plain at first.
    const nearEntry = clamp01(1 - dist / 800);
    for (const id of KIT_IDS) {
      const idx = KIT_INDEX[id];
      const n = fbm2(
        wx / scale + 37.1 * idx + 0.5,
        wy / scale - 23.7 * idx + 0.5,
        this.kitSalts[id],
        2,
      );
      let w = kits[id].bias * Math.pow(clamp01(n), 3.4);
      if (id === 'common_backrooms') w *= 1 + 2.2 * nearEntry * nearEntry;
      raw.push({ kit: id, weight: w });
    }
    // Normalize so the weights add up to 1 and sort high to low.
    const total = raw.reduce((s, k) => s + k.weight, 0) || 1;
    for (const k of raw) k.weight /= total;
    raw.sort((a, b) => b.weight - a.weight || KIT_IDS.indexOf(a.kit) - KIT_IDS.indexOf(b.kit));
    return raw;
  }

  /** Continuous value in [0,1) that selects the clean template for a kit. Long wavelength. */
  templateValue(kit: KitId, wx: number, wy: number): number {
    const scale = this.cfg.templateScale;
    const i = KIT_INDEX[kit];
    return clamp01(
      fbm2(wx / scale + 41.3 * i + 0.7, wy / scale - 27.9 * i + 0.3, this.templateSalts[kit], 1),
    );
  }

  templateIndex(kit: KitId, wx: number, wy: number, count: number): number {
    return Math.min(count - 1, Math.max(0, Math.floor(this.templateValue(kit, wx, wy) * count)));
  }

  /** Sample every field at one world point. All values are continuous functions of (wx, wy). */
  sample(wx: number, wy: number): AreaSample {
    const kitsW = this.kitWeights(wx, wy);
    const top = kitsW[0];
    const second = kitsW[1];
    let blend: { kit: KitId; mix: number } | null = null;
    if (second && top.weight > 0) {
      const ratio = second.weight / top.weight;
      const mix = clamp01((ratio - 0.78) / (0.97 - 0.78));
      if (mix > 0) blend = { kit: second.kit, mix };
    }

    const densityRaw = fbm2(wx / this.cfg.densityScale + 0.5, wy / this.cfg.densityScale + 0.5, this.salts.density, 2);
    const wallDensity = lerp(this.cfg.densityMin, this.cfg.densityMax, clamp01(densityRaw));
    const densityT = clamp01((wallDensity - this.cfg.densityMin) / (this.cfg.densityMax - this.cfg.densityMin));
    const densityBucket = Math.round(densityT * 8) / 8;

    const matRaw = clamp01(
      fbm2(wx / this.cfg.materialScale + 3.1, wy / this.cfg.materialScale - 1.7, this.salts.material, 2),
    );
    const pos = matRaw * 4;
    const lower = clamp(Math.floor(pos), 0, 4);
    const upper = Math.min(4, lower + 1);
    const matBlend = lower >= 4 ? 0 : clamp01(pos - lower);

    const decay = clamp01((fbm2(wx / this.cfg.decayScale + 8.2, wy / this.cfg.decayScale + 2.4, this.salts.decay, 2) - 0.22) / 0.58);

    const dist = this.distEntry(wx, wy);
    const base = clamp01(dist / 700);
    const noise = fbm2(wx / this.cfg.errorNoiseScale - 4.4, wy / this.cfg.errorNoiseScale + 6.6, this.salts.error, 1);
    const errorMul = clamp(0.35 + base * 0.95 + (noise - 0.5) * 0.5, 0.2, 1.8);

    return {
      kit: top.kit,
      kits: kitsW,
      blend,
      wallDensity,
      densityT,
      densityBucket,
      material: { pos, lower, upper, blend: matBlend },
      decay,
      errorMul,
      distEntry: dist,
    };
  }
}

/** Small helper used by tests and debug tools: is this point inside a soft border? */
export function isSoftBorder(sample: AreaSample): boolean {
  return sample.blend !== null;
}

export function mixColor(a: string, b: string, t: number): string {
  const pa = parseHex(a);
  const pb = parseHex(b);
  const r = Math.round(lerp(pa[0], pb[0], t));
  const g = Math.round(lerp(pa[1], pb[1], t));
  const bl = Math.round(lerp(pa[2], pb[2], t));
  return `rgb(${r},${g},${bl})`;
}

function parseHex(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

/** Deterministic hash helper for field debugging. */
export function fieldNoiseDebug(worldSeed: number, wx: number, wy: number): number {
  return hashNorm(worldSeed, 'debug', wx, wy);
}
