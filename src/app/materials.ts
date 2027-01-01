// PBR material library for the geometry walk renderer.
//
// Texture sets come from public/tex/manifest.json: six Poly Haven CC0 PBR sets (1K) and six
// procedurally generated sets for patterns Poly Haven does not carry (damask wallpaper,
// grasscloth, painted cinderblock, acoustic drop ceiling, artificial turf, micro detail).
// Each kit surface (wall/floor/ceiling) maps to a texture set and is re-coloured by tinting
// the set's average linear albedo to the kit's surface colour, so the engine palette and the
// weathered PBR detail both survive.

import { loadImage, type Vec3 } from './gl';

export type SurfaceKind = 'wall' | 'floor' | 'ceil';

export interface SurfaceDefLike {
  id: string;
  color: string;
  pattern: string;
}

export interface MaterialDef {
  id: number;
  key: string;
  /** 'surface' = kit architecture (arch program), 'prop' = props / fixtures (prop program) */
  type: 'surface' | 'prop';
  setKey: string;
  tile: number;
  tint: [number, number, number];
  roughMul: number;
  roughAdd: number;
  roughBase: number;
  normalStrength: number;
  metal: number;
  emissive: number;
  /** 0 none · 1 floor wear/wet · 2 wall grime · 3 ceiling stain */
  wear: 0 | 1 | 2 | 3;
  wet: boolean;
  skirt: boolean;
  art: string | null;
  doubleSided: boolean;
}

interface SetRecord {
  key: string;
  avg: Vec3; // average linear albedo
  avgRough: number;
  images: { albedo: HTMLImageElement; normal: HTMLImageElement; orm: HTMLImageElement };
}

interface SurfaceRule {
  set: string;
  tile?: number;
  roughMul: number;
  roughAdd?: number;
  normalStrength: number;
  wear: 0 | 1 | 2 | 3;
  wet?: boolean;
  skirt?: boolean;
}

/** pattern + surface kind → PBR set and shading parameters. */
const SURFACE_RULES: Record<string, SurfaceRule> = {
  'wall:floral': { set: 'floral', tile: 1.0, roughMul: 1.0, normalStrength: 0.65, wear: 2, skirt: true },
  'wall:stripe': { set: 'stripe', tile: 0.8, roughMul: 1.0, normalStrength: 0.7, wear: 2, skirt: true },
  'wall:tile': { set: 'floor_tiles_08', tile: 1.25, roughMul: 0.55, normalStrength: 0.9, wear: 2, skirt: true },
  'wall:block': { set: 'cinderblock', tile: 1.6, roughMul: 1.0, normalStrength: 1.0, wear: 2, skirt: true },
  'wall:concrete': { set: 'concrete_wall_008', tile: 2.7, roughMul: 0.95, normalStrength: 0.85, wear: 2, skirt: true },
  'wall:pooltile': { set: 'rounded_square_tiled_wall', tile: 0.9, roughMul: 0.42, normalStrength: 1.0, wear: 2, wet: true, skirt: false },
  'floor:carpet': { set: 'dirty_carpet', tile: 1.8, roughMul: 1.0, normalStrength: 1.0, wear: 1 },
  'floor:vinyl': { set: 'linoleum_brown', tile: 2.0, roughMul: 0.6, normalStrength: 0.55, wear: 1, wet: true },
  'floor:tile': { set: 'rounded_square_tiled_wall', tile: 1.1, roughMul: 0.42, normalStrength: 1.0, wear: 1, wet: true },
  'floor:grass': { set: 'turf', tile: 1.5, roughMul: 1.0, normalStrength: 0.9, wear: 1 },
  'floor:concrete': { set: 'concrete_floor_03', tile: 2.5, roughMul: 0.72, normalStrength: 0.85, wear: 1, wet: true },
  'ceil:drop': { set: 'dropceil', tile: 1.2, roughMul: 1.0, normalStrength: 0.75, wear: 3 },
};

/** Set-level defaults (used when a rule is missing). */
const SET_TILE: Record<string, number> = {
  dirty_carpet: 1.8,
  concrete_wall_008: 2.7,
  concrete_floor_03: 2.5,
  linoleum_brown: 2.0,
  rounded_square_tiled_wall: 0.9,
  floor_tiles_08: 1.25,
  floral: 1.0,
  stripe: 0.8,
  cinderblock: 1.6,
  dropceil: 1.2,
  turf: 1.5,
  micro: 0.5,
};

export interface PropMatSpec {
  color: string;
  rough: number;
  metal?: number;
  emissive?: number;
  art?: string;
  doubleSided?: boolean;
}

/** Material palette for props, fixtures and wall art. Keys are used by props3d.ts. */
export const PROP_MATS: Record<string, PropMatSpec> = {
  steel_dark: { color: '#3b4044', rough: 0.48, metal: 0.65 },
  steel: { color: '#858b8e', rough: 0.42, metal: 0.75 },
  chrome: { color: '#b9bec2', rough: 0.18, metal: 0.95 },
  steel_green: { color: '#4c584f', rough: 0.52, metal: 0.45 },
  steel_white: { color: '#c9c7bd', rough: 0.5, metal: 0.3 },
  wood_dark: { color: '#4b3626', rough: 0.6 },
  laminate: { color: '#8a6f50', rough: 0.42 },
  laminate_grey: { color: '#77756c', rough: 0.45 },
  laminate_light: { color: '#b3a88d', rough: 0.44 },
  plastic_beige: { color: '#c1b79b', rough: 0.56 },
  plastic_dark: { color: '#2a2b2d', rough: 0.5 },
  plastic_white: { color: '#d8d5cc', rough: 0.42 },
  plastic_red: { color: '#7e2c24', rough: 0.5 },
  plastic_blue: { color: '#3d5c78', rough: 0.5 },
  plastic_yellow: { color: '#b3922c', rough: 0.5 },
  vinyl_brown: { color: '#5b4030', rough: 0.46 },
  vinyl_teal: { color: '#376564', rough: 0.46 },
  vinyl_ochre: { color: '#9c7732', rough: 0.46 },
  fabric_grey: { color: '#6b6a66', rough: 0.92 },
  fabric_blue: { color: '#46586c', rough: 0.92 },
  fabric_red: { color: '#6e3a35', rough: 0.92 },
  cardboard: { color: '#9b7c52', rough: 0.88 },
  cardboard_dark: { color: '#7c6140', rough: 0.9 },
  pallet_wood: { color: '#a18155', rough: 0.86 },
  plant_green: { color: '#3f6b32', rough: 0.72, doubleSided: true },
  plant_dark: { color: '#2c4c26', rough: 0.75, doubleSided: true },
  pot_terracotta: { color: '#8a5a3e', rough: 0.82 },
  pot_dark: { color: '#3a3936', rough: 0.75 },
  water_blue: { color: '#86b0cf', rough: 0.1 },
  paper: { color: '#d8d3c4', rough: 0.9 },
  cork: { color: '#a78358', rough: 0.92 },
  rubber_dark: { color: '#232425', rough: 0.65 },
  brass: { color: '#b08b45', rough: 0.32, metal: 0.85 },
  lamp_glow: { color: '#ffe6b0', rough: 0.4, emissive: 3.2 },
  light_lens: { color: '#f6f4ea', rough: 0.35, emissive: 3.6 },
  art_clock: { color: '#ffffff', rough: 0.45, art: 'clock' },
  art_calendar: { color: '#ffffff', rough: 0.85, art: 'calendar' },
  art_calendar_feb29: { color: '#ffffff', rough: 0.85, art: 'calendar_feb29' },
  art_notice: { color: '#ffffff', rough: 0.88, art: 'notice' },
  art_print: { color: '#ffffff', rough: 0.6, art: 'print' },
  art_whiteboard: { color: '#ffffff', rough: 0.16, art: 'whiteboard' },
  art_exit: { color: '#ffffff', rough: 0.4, emissive: 2.6, art: 'exit' },
  art_monitor: { color: '#ffffff', rough: 0.22, emissive: 1.8, art: 'monitor' },
  art_can: { color: '#ffffff', rough: 0.34, metal: 0.35, art: 'can' },
  art_label: { color: '#ffffff', rough: 0.35, metal: 0.6, art: 'label' },
};

export const TRIM_MAT_KEY = '__trim';
export const FIXTURE_FRAME_MAT_KEY = '__fixture_frame';

export function hexToLinear(hex: string): Vec3 {
  const h = hex.replace('#', '');
  const f = (i: number): number => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return [f(0), f(2), f(4)];
}

const BASE_URL = (import.meta.env.BASE_URL || './').replace(/\/?$/, '/');

function imageAverage(img: HTMLImageElement): { avg: Vec3; rough: number } | null {
  try {
    const c = document.createElement('canvas');
    c.width = 24;
    c.height = 24;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, 24, 24);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let r = 0, g = 0, b = 0;
    const n = 24 * 24;
    for (let i = 0; i < n; i++) {
      const pr = d[i * 4] / 255, pg = d[i * 4 + 1] / 255, pb = d[i * 4 + 2] / 255;
      r += pr <= 0.04045 ? pr / 12.92 : Math.pow((pr + 0.055) / 1.055, 2.4);
      g += pg <= 0.04045 ? pg / 12.92 : Math.pow((pg + 0.055) / 1.055, 2.4);
      b += pb <= 0.04045 ? pb / 12.92 : Math.pow((pb + 0.055) / 1.055, 2.4);
    }
    return { avg: [r / n, g / n, b / n], rough: 0.5 };
  } catch {
    return null;
  }
}

function ormAverageRough(img: HTMLImageElement): number {
  try {
    const c = document.createElement('canvas');
    c.width = 24;
    c.height = 24;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 0.7;
    ctx.drawImage(img, 0, 0, 24, 24);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let s = 0;
    const n = 24 * 24;
    for (let i = 0; i < n; i++) s += d[i * 4 + 1] / 255;
    return s / n;
  } catch {
    return 0.7;
  }
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export class MaterialLibrary {
  readonly materials: MaterialDef[] = [];
  readonly sets = new Map<string, SetRecord>();
  loaded = false;
  error: string | null = null;

  private byKey = new Map<string, number>();
  private targets: Array<Vec3 | null> = [];
  private readyPromise: Promise<void>;

  constructor() {
    this.readyPromise = this.load();
  }

  whenReady(): Promise<void> {
    return this.readyPromise;
  }

  private async load(): Promise<void> {
    try {
      const manifestUrl = `${BASE_URL}tex/manifest.json`;
      const res = await fetch(manifestUrl);
      if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
      const man = (await res.json()) as {
        ph?: Record<string, { name: string; author: string; files: { albedo: string; normal: string; orm: string } }>;
        gen?: Record<string, { name: string; tile: number; files: { albedo: string; normal: string; orm: string } }>;
      };
      const jobs: Promise<void>[] = [];
      const add = (key: string, files: { albedo: string; normal: string; orm: string }): void => {
        jobs.push(
          (async () => {
            const [albedo, normal, orm] = await Promise.all([
              loadImage(`${BASE_URL}tex/${files.albedo}`),
              loadImage(`${BASE_URL}tex/${files.normal}`),
              loadImage(`${BASE_URL}tex/${files.orm}`),
            ]);
            const a = imageAverage(albedo);
            this.sets.set(key, {
              key,
              avg: a?.avg ?? [0.5, 0.5, 0.5],
              avgRough: ormAverageRough(orm),
              images: { albedo, normal, orm },
            });
          })(),
        );
      };
      for (const [key, e] of Object.entries(man.ph ?? {})) add(key, e.files);
      for (const [key, e] of Object.entries(man.gen ?? {})) add(key, e.files);
      await Promise.all(jobs);
    } catch (err) {
      this.error = String(err);
      console.warn('materials: texture load failed', err);
    }
    // Recompute tints now that set averages are known.
    for (const m of this.materials) this.computeTint(m);
    this.loaded = true;
  }

  private computeTint(m: MaterialDef): void {
    const target = this.targets[m.id];
    const set = this.sets.get(m.setKey);
    if (!target || !set) {
      m.tint = [1, 1, 1];
      return;
    }
    m.tint = [
      clamp(target[0] / Math.max(set.avg[0], 0.025), 0.02, 8),
      clamp(target[1] / Math.max(set.avg[1], 0.025), 0.02, 8),
      clamp(target[2] / Math.max(set.avg[2], 0.025), 0.02, 8),
    ];
  }

  private register(key: string, make: () => { def: Omit<MaterialDef, 'id' | 'key' | 'tint'>; target: Vec3 | null }): number {
    const hit = this.byKey.get(key);
    if (hit !== undefined) return hit;
    const { def, target } = make();
    const id = this.materials.length;
    const mat: MaterialDef = { ...def, id, key, tint: [1, 1, 1] };
    this.materials.push(mat);
    this.targets.push(target);
    this.byKey.set(key, id);
    if (this.loaded) this.computeTint(mat);
    return id;
  }

  /** Material id for a kit surface (creates + caches on first use). */
  surfaceMaterial(def: SurfaceDefLike, kind: SurfaceKind): number {
    const key = `${kind}|${def.id}|${def.color}|${def.pattern}`;
    return this.register(key, () => {
      const ruleKey = `${kind}:${def.pattern}`;
      const rule = SURFACE_RULES[ruleKey] ?? (kind === 'ceil' ? SURFACE_RULES['ceil:drop'] : kind === 'wall' ? SURFACE_RULES['wall:concrete'] : SURFACE_RULES['floor:concrete']);
      return {
        def: {
          type: 'surface',
          setKey: rule.set,
          tile: rule.tile ?? SET_TILE[rule.set] ?? 1.5,
          roughMul: rule.roughMul,
          roughAdd: rule.roughAdd ?? 0,
          roughBase: 0,
          normalStrength: rule.normalStrength,
          metal: 0,
          emissive: 0,
          wear: rule.wear,
          wet: rule.wet ?? false,
          skirt: rule.skirt ?? false,
          art: null,
          doubleSided: false,
        },
        target: hexToLinear(def.color),
      };
    });
  }

  /** Material id for a prop / fixture palette key (PROP_MATS, TRIM, fixture frame). */
  propMaterial(key: string): number {
    return this.register(`prop|${key}`, () => {
      if (key === TRIM_MAT_KEY) {
        return {
          def: {
            type: 'surface',
            setKey: 'micro',
            tile: 0.5,
            roughMul: 0.85,
            roughAdd: 0.12,
            roughBase: 0,
            normalStrength: 0.3,
            metal: 0,
            emissive: 0,
            wear: 0,
            wet: false,
            skirt: false,
            art: null,
            doubleSided: false,
          },
          target: hexToLinear('#3a322a'),
        };
      }
      if (key === FIXTURE_FRAME_MAT_KEY) {
        return {
          def: {
            type: 'prop',
            setKey: 'micro',
            tile: 0.5,
            roughMul: 1,
            roughAdd: 0,
            roughBase: 0.45,
            normalStrength: 0.25,
            metal: 0.2,
            emissive: 0,
            wear: 0,
            wet: false,
            skirt: false,
            art: null,
            doubleSided: false,
          },
          target: hexToLinear('#cfcdc4'),
        };
      }
      const spec = PROP_MATS[key] ?? { color: '#808080', rough: 0.6 };
      const art = spec.art ?? null;
      return {
        def: {
          type: 'prop',
          setKey: 'micro',
          tile: 0.5,
          roughMul: 1,
          roughAdd: 0,
          roughBase: spec.rough,
          normalStrength: 0.45,
          metal: spec.metal ?? 0,
          emissive: spec.emissive ?? 0,
          wear: 0,
          wet: false,
          skirt: false,
          art,
          doubleSided: spec.doubleSided ?? false,
        },
        target: art ? null : hexToLinear(spec.color),
      };
    });
  }
}

/** Shared singleton: starts loading right away. */
export const library = new MaterialLibrary();
