// Walk prototype: first-person software raycaster on the 1 m grid. It consumes the same public API
// as any game would: chunk views, cell queries, triggers, deltas and observation memory.
//
// Rendering notes:
// - Super-chunks near the player come from background workers (ScLoader); the engine's World
//   adopts them. The player's own super-chunk is loaded synchronously on spawn and pocket return.
//   Neighbour plans are treated as solid dark until they arrive, so a frame never waits on one.
// - Surfaces are sampled from generated albedo + roughness + normal-map textures (textures.ts)
//   with distance mip selection; props are alpha-blended sprite textures (sprites.ts).
// - Lighting is linear HDR: per-room bounce-tinted ambient plus real ceiling fixtures (colour
//   temperature, inverse-square falloff, normal-mapped diffuse, roughness-driven specular,
//   Fresnel rim), light in-scatter into lit haze, a quarter-res bloom pass, ACES filmic tone
//   mapping, vignette and dither grain, then a light edge-directed anti-aliasing pass.
// - Ceilings cast at each room's true height (with a riser where the ceiling steps down). Floors
//   take baked wear decals, prop contact / directional shadows and planar reflections on glossy or
//   wet surfaces. Wall corners are beveled, and thin props add backlit translucency.
// - Lamps stay steady. Only the few flickering fixtures dim, and only slowly and briefly (no
//   strobing): the light source itself drops, so just its own pool dims.
// - While nothing moves, the view redraws only a few times a second (flicker and audio stay alive).
import {
  World,
  floorDiv,
  kitById,
  propsData,
  type Fixture,
  type KitId,
  type LightState,
  type Pocket,
  type Prop,
  type Room,
  type SuperChunk,
  type TriggerResult,
  type WearMark,
} from '../core/index';
import { HumAudio, type AudioVoice } from './audio';
import { FUNCTION_SHORT } from './inspector';
import type { ScLoader } from './scLoader';
import { getSurfaceTexture, kelvinRGB, smoothstep, type FamTextures, type SurfLevel } from './textures';
import { actorTexture, propTexture, type SpriteTex } from './sprites';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface WalkStatus {
  space: 'world' | 'pocket';
  pocketId?: string;
  pocketSize?: number;
  pocketRooms?: number;
  x: number;
  y: number;
  angle: number;
  pitch: number;
  gx: number;
  gy: number;
  sx?: number;
  sy?: number;
  cx?: number;
  cy?: number;
  chunkStable?: boolean;
  roomId: number;
  roomFn: string;
  roomArea?: number;
  ceiling?: number;
  kit: string;
  copyDepth?: number;
  mutations?: string[];
  scErrors: number;
  nearbyErrors: number;
  liveFixtures: number;
  deadFixtures: number;
  linksNearby: number;
  pendingUnstable: number;
  seenChunks: number;
  trigger: string | null;
  vhs: boolean;
  soundOn: boolean;
}

export interface WalkCallbacks {
  onStatus: (status: WalkStatus) => void;
}

type RGB = [number, number, number];

interface Prepared {
  pocket: boolean;
  ox: number;
  oy: number;
  size: number;
  kitId: KitId;
  cellType: Uint8Array;
  roomId: Int16Array;
  fam: Int16Array;
  ceil: Float32Array;
  /** Material textures per family index (only the families this plan uses are built). */
  tex: FamTextures[];
  /** Ceiling fixtures of the plan, a per-cell overlay (0 = none, else fixture index + 1) and
   *  their linear light tint and current lit level. */
  fixtures: Fixture[];
  fixIdx: Int16Array;
  fixR: Float32Array;
  fixG: Float32Array;
  fixB: Float32Array;
  fixLit: Float32Array;
  /** Per-room bounce ambient tint (linear RGB, luminance ~1) colored by the room's surfaces. */
  ambR: Float32Array;
  ambG: Float32Array;
  ambB: Float32Array;
  /** Baked wear decals on the size x size metre grid (bilinear sampled; null when clean). */
  wearFloor: Float32Array | null;
  wearWet: Float32Array | null;
  wearWall: Float32Array | null;
  wearCeil: Float32Array | null;
  /** Soft contact and directional prop shadows on a 2x grid (0.5 m cells). */
  shadow: Float32Array | null;
}

interface Sprite {
  x: number;
  y: number;
  zBase: number;
  zTop: number;
  halfW: number;
  tex: SpriteTex;
  em: number; // self-lit emissive strength (0 = lit by the scene)
  bloom: number; // bloom halo weight for emissive sprites
  tint: RGB;
  light: number; // room brightness for non-emissive sprites
  /** Subsurface tint for thin translucent props (plants, pale plastic); null for opaque. */
  sss: RGB | null;
  prep: Prepared | null;
  rid: number;
}

// Active light sources for one frame (filled by collectSprites, read by the shading loops).
interface LightCand {
  prep: Prepared;
  rid: number;
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
  i: number;
  score: number;
}

const EYE = 1.62;
const NOMINAL_CEIL = 2.8;
const FOV = (75 * Math.PI) / 180;
const MAX_DIST = 42;

// Look up/down uses a horizon shear (fast and stable). Limit pitch to about 45 degrees so the
// shift stays plausible for the 75 degree field of view, and never feels locked.
const PITCH_LIMIT = 0.8;
const MOUSE_SENS = 0.0023;
const TOUCH_LOOK_SENS = 0.0042;
const KEY_LOOK_RATE = 1.5;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const hashNum = (x: number): number => {
  const v = Math.sin(x * 12.9898 + 4.1414) * 43758.5453;
  return v - Math.floor(v);
};

/** Fast integer hash in [0, 1). Replaces sine hashes in the per-pixel paths. */
const ihash = (x: number, y: number): number => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
};

// Rooms stay bright; dead or missing fixtures only take the edge off the room's ambient light.
const LIGHT_WEIGHTS: Record<LightState, number> = { steady: 1, buzz: 0.95, flicker: 0.94, dead: 0.42 };

// Linear-HDR lighting constants.
const LIGHT_INTEN = 0.8; // peak diffuse contribution of one live fixture
const LIGHT_K = 0.115; // inverse-square falloff constant (light radius ~2.95 m)
const LIGHT_CUT = 15 * 15; // lights farther than this from a pixel are ignored (beyond 15 m a lamp adds under 2% light)
const MAX_LIGHTS = 8; // closest / most in-view fixtures that become light sources
const SPEC_LIGHTS = 2; // specular highlights are evaluated for the nearest few lights only
const AMB_BASE = 0.255; // room ambient at brightness 1.0
const AMB_R = 1.0;
const AMB_G = 0.965;
const AMB_B = 0.9;
const HAZE_R = 0.27; // lit volumetric haze colour (linear)
const HAZE_G = 0.235;
const HAZE_B = 0.155;
const HAZE_LIN = 0.013; // haze density: extinction = HAZE_LIN * d + HAZE_QUAD * d^2
const HAZE_QUAD = 0.00045;
// Extinction lookup table (depth in metres) so per-pixel fog needs no Math.exp.
const FOG_N = 512;
const FOG_MAX = 48;
const FOG_LUT = new Float32Array(FOG_N + 1);
for (let i = 0; i <= FOG_N; i++) {
  const d = (i / FOG_N) * FOG_MAX;
  FOG_LUT[i] = Math.exp(-d * HAZE_LIN - d * d * HAZE_QUAD);
}
const fogTrans = (d: number): number => {
  if (d <= 0) return 1;
  if (d >= FOG_MAX) return FOG_LUT[FOG_N];
  const f = (d / FOG_MAX) * FOG_N;
  const i = f | 0;
  return FOG_LUT[i] + (FOG_LUT[i + 1] - FOG_LUT[i]) * (f - i);
};
const BLOOM_STRENGTH = 0.8;
const EXPOSURE = 1.05;
// Fresnel rim, light in-scatter and planar reflection gains.
const FRESNEL_F0 = 0.04; // dielectric base reflectance at normal incidence
const RIM_GAIN = 0.5; // grazing-angle rim light added to the room ambient
const SCAT_GAIN = 0.05; // fixture light scattered into the volumetric haze
const SCAT_K = 0.05; // broad falloff for in-scatter (lights glow through haze far out)
const REFL_GAIN = 0.5; // planar floor reflection strength
const BEVEL_W = 0.055; // wall corner bevel width in metres

// sRGB <-> linear lookup tables (textures and sprites are stored sRGB, shading is linear).
const S2L = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  S2L[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const L2S_N = 4096;
const L2S = new Float32Array(L2S_N);
for (let i = 0; i < L2S_N; i++) {
  const c = i / (L2S_N - 1);
  L2S[i] = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

// Per-pixel scratch buffers (single-threaded renderer).
const S = new Float32Array(8); // sampled texture: r, g, b, rough, nx, ny
const L = new Float32Array(12); // shaded light: diffuse rgb, specular rgb, in-scatter rgb, fresnel
const AA_T = new Float32Array(3); // anti-aliasing tap scratch

/** Bilinear sample of the packed sRGB frame at pixel-centre coordinates (0..W-1, 0..H-1). */
const samplePacked = (src: Uint32Array, W: number, H: number, fx: number, fy: number, out: Float32Array): void => {
  let x = fx;
  let y = fy;
  if (x < 0) x = 0;
  else if (x > W - 1.001) x = W - 1.001;
  if (y < 0) y = 0;
  else if (y > H - 1.001) y = H - 1.001;
  const x0 = x | 0;
  const y0 = y | 0;
  const tx = x - x0;
  const ty = y - y0;
  const i00 = y0 * W + x0;
  const c00 = src[i00];
  const c10 = src[i00 + 1];
  const c01 = src[i00 + W];
  const c11 = src[i00 + W + 1];
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  out[0] = (c00 & 255) * w00 + (c10 & 255) * w10 + (c01 & 255) * w01 + (c11 & 255) * w11;
  out[1] = ((c00 >>> 8) & 255) * w00 + ((c10 >>> 8) & 255) * w10 + ((c01 >>> 8) & 255) * w01 + ((c11 >>> 8) & 255) * w11;
  out[2] = ((c00 >>> 16) & 255) * w00 + ((c10 >>> 16) & 255) * w10 + ((c01 >>> 16) & 255) * w01 + ((c11 >>> 16) & 255) * w11;
};

/** Bilinear sample of a baked decal grid (values at cell centres; zero outside the grid). */
const sampleGrid = (g: Float32Array, n: number, fx: number, fy: number): number => {
  if (fx < -0.5 || fy < -0.5 || fx > n + 0.5 || fy > n + 0.5) return 0;
  let x = fx - 0.5;
  let y = fy - 0.5;
  if (x < 0) x = 0;
  else if (x > n - 1.001) x = n - 1.001;
  if (y < 0) y = 0;
  else if (y > n - 1.001) y = n - 1.001;
  const x0 = x | 0;
  const y0 = y | 0;
  const tx = x - x0;
  const ty = y - y0;
  const i = y0 * n + x0;
  const a = g[i] + (g[i + 1] - g[i]) * tx;
  const b = g[i + n] + (g[i + n + 1] - g[i + n]) * tx;
  return a + (b - a) * ty;
};

/** Bilinear sample of one mip level. fu, fv are in texture repeats (wrapped automatically). */
const sampleLevel = (lv: SurfLevel, fu: number, fv: number, out: Float32Array): void => {
  const n = lv.n;
  const invN = 1 / n;
  let x = fu * n - 0.5;
  let y = fv * n - 0.5;
  x -= Math.floor(x * invN) * n;
  y -= Math.floor(y * invN) * n;
  const x0 = x | 0;
  const y0 = y | 0;
  const tx = x - x0;
  const ty = y - y0;
  const x1 = x0 + 1 === n ? 0 : x0 + 1;
  const y1 = y0 + 1 === n ? 0 : y0 + 1;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  const i00 = y0 * n + x0;
  const i10 = y0 * n + x1;
  const i01 = y1 * n + x0;
  const i11 = y1 * n + x1;
  const R = lv.r;
  const G = lv.g;
  const B = lv.b;
  const RO = lv.rough;
  const NX = lv.nx;
  const NY = lv.ny;
  out[0] = (R[i00] * w00 + R[i10] * w10 + R[i01] * w01 + R[i11] * w11) * (1 / 255);
  out[1] = (G[i00] * w00 + G[i10] * w10 + G[i01] * w01 + G[i11] * w11) * (1 / 255);
  out[2] = (B[i00] * w00 + B[i10] * w10 + B[i01] * w01 + B[i11] * w11) * (1 / 255);
  out[3] = (RO[i00] * w00 + RO[i10] * w10 + RO[i01] * w01 + RO[i11] * w11) * (1 / 255);
  out[4] = (NX[i00] * w00 + NX[i10] * w10 + NX[i01] * w01 + NX[i11] * w11) * (1 / 127);
  out[5] = (NY[i00] * w00 + NY[i10] * w10 + NY[i01] * w01 + NY[i11] * w11) * (1 / 127);
};

/** Numeric key for a delta grid override cell (supports negative world coordinates). */
const OV_STRIDE = 1 << 22;
const ovKey = (gx: number, gy: number): number => gy * OV_STRIDE + gx;

const CUE_TEXT: Record<string, string> = {
  vent_groan: 'A vent groans somewhere.',
  pipe_tick: 'A pipe ticks.',
  distant_thud: 'A distant thud.',
};

/* ------------------------------------------------------------------ */
/* WalkMode                                                            */
/* ------------------------------------------------------------------ */

export class WalkMode {
  private world: World;
  private ctx: CanvasRenderingContext2D;
  private W = 320;
  private H = 180;
  private img: ImageData | null = null;
  private buf: Uint32Array = new Uint32Array(0);
  private zbuf: Float32Array = new Float32Array(0);
  /** Linear HDR framebuffer (3 floats per pixel) and quarter-res bloom buffers. */
  private lin: Float32Array = new Float32Array(0);
  private bloomW = 0;
  private bloomH = 0;
  private bloomA: Float32Array = new Float32Array(0);
  private bloomB: Float32Array = new Float32Array(0);
  /** Pre-AA packed sRGB frame and its luma grid. */
  private aaBuf: Uint32Array = new Uint32Array(0);
  private lumaBuf: Float32Array = new Float32Array(0);
  private frameNo = 0;

  private space: { kind: 'world' } | { kind: 'pocket'; pocket: Pocket } = { kind: 'world' };
  private px = 64.5;
  private py = 64.5;
  private angle = 0;
  private pitch = 0;
  private running = false;
  private raf = 0;
  private lastT = 0;
  private time = 0;
  private bobPhase = 0;
  private bob = 0;

  private keys = new Set<string>();
  private locked = false;
  private sprint = false;
  private lookPointer: number | null = null;
  private lastLookX = 0;
  private lastLookY = 0;
  private lastTouchAt = -1e9;
  private stickPointer: number | null = null;
  private joyFwd = 0;
  private joyStrafe = 0;
  private touchTipShown = false;
  private audio = new HumAudio();
  vhs = false;

  // Super-chunks near the player. Plans arrive from background workers (ScLoader); the 3x3 grid
  // around the player's super-chunk is prepared for the raycaster.
  private loader: ScLoader | null = null;
  private preps = new Map<string, Prepared>();
  private prepCache = new WeakMap<SuperChunk, Prepared>();
  private gridSx = NaN;
  private gridSy = NaN;
  private prepGrid: Array<Prepared | null> = [null, null, null, null, null, null, null, null, null];
  private currentSC: SuperChunk | null = null;
  private currentPrep: Prepared | null = null;
  private pocketPrep: Prepared | null = null;
  private voidPrep: Prepared;
  private brightScKey = '';

  private overrides = new Map<number, { type: number; roomId: number }>();
  private overrideVer = -1;
  /** Per-room base brightness for the current super-chunk, indexed by room id. */
  private bright = new Float32Array(0);
  /** Active light sources for the current frame. */
  private lightCount = 0;
  private lPrep: Array<Prepared | null> = new Array(MAX_LIGHTS).fill(null);
  private lRid = new Int16Array(MAX_LIGHTS);
  private lX = new Float32Array(MAX_LIGHTS);
  private lY = new Float32Array(MAX_LIGHTS);
  private lZ = new Float32Array(MAX_LIGHTS);
  private lCr = new Float32Array(MAX_LIGHTS);
  private lCg = new Float32Array(MAX_LIGHTS);
  private lCb = new Float32Array(MAX_LIGHTS);
  private lI = new Float32Array(MAX_LIGHTS);
  /** Smoothed lit level of flickering fixtures (0..1), so dim episodes ease in and out. */
  private flicker = new Map<number, number>();

  private trigger: TriggerResult | null = null;
  private triggerLabel: string | null = null;
  private pocketReturn = false;
  private activeLinkId: string | null = null;
  private lastCellKey = '';
  private lastHintShown = '';
  private announced = new Set<string>();
  private nearby = { errors: 0, links: 0, live: 0, dead: 0 };

  private dirty = true;
  private lastRenderT = -1;
  private obsTimer = 0;
  private stepTimer = 0;
  private statusTimer = 0;
  private toastTimer = 0;
  private ro: ResizeObserver;
  private touchStick: HTMLElement | null;
  private touchKnob: HTMLElement | null;
  private touchUse: HTMLButtonElement | null;
  private touchRun: HTMLButtonElement | null;
  private walkRunBtn: HTMLButtonElement | null;

  constructor(
    private canvas: HTMLCanvasElement,
    private wrap: HTMLElement,
    private hudEl: HTMLElement,
    private hintEl: HTMLElement,
    private toastEl: HTMLElement,
    private worldIn: World,
    private cb: WalkCallbacks,
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas not available');
    this.ctx = ctx;
    this.world = worldIn;
    this.touchStick = document.getElementById('touchStick');
    this.touchKnob = document.getElementById('touchKnob');
    this.touchUse = document.getElementById('touchUse') as HTMLButtonElement | null;
    this.touchRun = document.getElementById('touchRun') as HTMLButtonElement | null;
    this.walkRunBtn = document.getElementById('walkRunBtn') as HTMLButtonElement | null;
    this.voidPrep = {
      pocket: false,
      ox: 0,
      oy: 0,
      size: 1,
      kitId: 'common_backrooms',
      cellType: new Uint8Array([1]),
      roomId: new Int16Array([-1]),
      fam: new Int16Array(1),
      ceil: new Float32Array([NOMINAL_CEIL]),
      tex: [],
      fixtures: [],
      fixIdx: new Int16Array(1),
      fixR: new Float32Array(0),
      fixG: new Float32Array(0),
      fixB: new Float32Array(0),
      fixLit: new Float32Array(0),
      ambR: new Float32Array([1]),
      ambG: new Float32Array([1]),
      ambB: new Float32Array([1]),
      wearFloor: null,
      wearWet: null,
      wearWall: null,
      wearCeil: null,
      shadow: null,
    };
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.resize();
    this.resetToSpawn();
  }

  /* ---------------- lifecycle ---------------- */

  setWorld(world: World): void {
    this.world = world;
    this.prepCache = new WeakMap();
    this.preps.clear();
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.prepGrid.fill(null);
    this.currentSC = null;
    this.currentPrep = null;
    this.brightScKey = '';
    this.overrideVer = -1;
    this.announced.clear();
    this.resetToSpawn();
    this.callbacksStatus();
  }

  setLoader(loader: ScLoader | null): void {
    this.loader = loader;
    if (!loader) return;
    loader.subscribe((sc) => this.onScReady(sc));
  }

  private resetToSpawn(): void {
    const spawn = this.world.getSpawn();
    this.space = { kind: 'world' };
    this.pocketPrep = null;
    this.currentPrep = null;
    this.currentSC = null;
    this.px = spawn.x;
    this.py = spawn.y;
    this.angle = spawn.angle;
    this.pitch = 0;
    this.setSprint(false);
    this.resetStick();
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.activeLinkId = null;
    this.lastCellKey = '';
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.prepGrid.fill(null);
    this.dirty = true;
    this.ensureGrid(Math.floor(this.px), Math.floor(this.py));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.audio.setPaused(false);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pointerdown', this.onPointerDetect, true);
    document.addEventListener('pointerlockchange', this.onLockChange);
    this.canvas.addEventListener('mousemove', this.onMouseMove);
    this.canvas.addEventListener('click', this.onCanvasClick);
    this.canvas.addEventListener('pointerdown', this.onCanvasPointerDown);
    this.canvas.addEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.addEventListener('pointerup', this.onCanvasPointerEnd);
    this.canvas.addEventListener('pointercancel', this.onCanvasPointerEnd);
    this.canvas.addEventListener('lostpointercapture', this.onCanvasPointerEnd);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    this.bindControls();
    this.detectTouchLayout();
    this.dirty = true;
    this.issueWanted();
    this.lastT = performance.now();
    this.loop(this.lastT);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('pointerdown', this.onPointerDetect, true);
    document.removeEventListener('pointerlockchange', this.onLockChange);
    this.canvas.removeEventListener('mousemove', this.onMouseMove);
    this.canvas.removeEventListener('click', this.onCanvasClick);
    this.canvas.removeEventListener('pointerdown', this.onCanvasPointerDown);
    this.canvas.removeEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.removeEventListener('pointerup', this.onCanvasPointerEnd);
    this.canvas.removeEventListener('pointercancel', this.onCanvasPointerEnd);
    this.canvas.removeEventListener('lostpointercapture', this.onCanvasPointerEnd);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.unbindControls();
    this.resetInputs();
    this.loader?.clearWanted('walk');
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.audio.update([], { x: this.px, y: this.py, angle: this.angle });
    this.audio.setPaused(true);
  }

  destroy(): void {
    this.stop();
    this.ro.disconnect();
    this.audio.dispose();
  }

  async toggleSound(): Promise<boolean> {
    const on = await this.audio.toggle();
    const btn = document.getElementById('walkSoundBtn');
    if (btn) {
      btn.textContent = `sound: ${on ? 'on' : 'off'}`;
      btn.classList.toggle('on', on);
    }
    this.dirty = true;
    return on;
  }

  setVhs(on: boolean): void {
    this.vhs = on;
    this.wrap.classList.toggle('vhs', on);
    const btn = document.getElementById('walkVhsBtn');
    if (btn) {
      btn.textContent = `VHS: ${on ? 'on' : 'off'}`;
      btn.classList.toggle('on', on);
    }
  }

  /** Sprint is a toggle: press Shift (or RUN) once to run, again to walk. */
  toggleSprint(): void {
    this.setSprint(!this.sprint);
  }

  private setSprint(on: boolean): void {
    if (this.sprint === on) return;
    this.sprint = on;
    this.syncSprintUI();
    this.dirty = true;
  }

  private syncSprintUI(): void {
    const on = this.sprint;
    if (this.walkRunBtn) {
      this.walkRunBtn.textContent = `run: ${on ? 'on' : 'off'}`;
      this.walkRunBtn.classList.toggle('on', on);
      this.walkRunBtn.setAttribute('aria-pressed', String(on));
    }
    if (this.touchRun) {
      this.touchRun.classList.toggle('on', on);
      this.touchRun.setAttribute('aria-pressed', String(on));
    }
  }

  private resetInputs(): void {
    this.keys.clear();
    this.lookPointer = null;
    this.resetStick();
    this.setSprint(false);
    this.dirty = true;
  }

  /* Control buttons and the stick are bound only while walk mode is active. */

  private onTouchUse = (): void => {
    this.interact();
    this.touchUse?.blur();
    this.dirty = true;
  };

  private onTouchRun = (): void => {
    this.toggleSprint();
    this.touchRun?.blur();
  };

  private onWalkRun = (): void => {
    this.toggleSprint();
    this.walkRunBtn?.blur();
  };

  private bindControls(): void {
    this.touchUse?.addEventListener('click', this.onTouchUse);
    this.touchRun?.addEventListener('click', this.onTouchRun);
    this.walkRunBtn?.addEventListener('click', this.onWalkRun);
    if (this.touchStick) {
      this.touchStick.addEventListener('pointerdown', this.onStickDown);
      this.touchStick.addEventListener('pointermove', this.onStickMove);
      this.touchStick.addEventListener('pointerup', this.onStickUp);
      this.touchStick.addEventListener('pointercancel', this.onStickUp);
      this.touchStick.addEventListener('lostpointercapture', this.onStickUp);
    }
  }

  private unbindControls(): void {
    this.touchUse?.removeEventListener('click', this.onTouchUse);
    this.touchRun?.removeEventListener('click', this.onTouchRun);
    this.walkRunBtn?.removeEventListener('click', this.onWalkRun);
    if (this.touchStick) {
      this.touchStick.removeEventListener('pointerdown', this.onStickDown);
      this.touchStick.removeEventListener('pointermove', this.onStickMove);
      this.touchStick.removeEventListener('pointerup', this.onStickUp);
      this.touchStick.removeEventListener('pointercancel', this.onStickUp);
      this.touchStick.removeEventListener('lostpointercapture', this.onStickUp);
    }
  }

  private resize(): void {
    const rect = this.wrap.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return;
    // Scale the internal resolution with the view (chunky on phones, sharper on desktop).
    const W = Math.max(300, Math.min(400, Math.round(rect.width * 0.52)));
    const H = Math.max(140, Math.min(380, Math.round((W * rect.height) / rect.width)));
    if (W === this.W && H === this.H && this.img) return;
    this.W = W;
    this.H = H;
    this.canvas.width = W;
    this.canvas.height = H;
    this.img = this.ctx.createImageData(W, H);
    this.buf = new Uint32Array(this.img.data.buffer);
    this.zbuf = new Float32Array(W);
    this.lin = new Float32Array(W * H * 3);
    this.bloomW = Math.ceil(W / 4);
    this.bloomH = Math.ceil(H / 4);
    this.bloomA = new Float32Array(this.bloomW * this.bloomH * 3);
    this.bloomB = new Float32Array(this.bloomW * this.bloomH * 3);
    this.aaBuf = new Uint32Array(W * H);
    this.lumaBuf = new Float32Array(W * H);
    this.dirty = true;
  }

  /* ---------------- status ---------------- */

  private callbacksStatus(): void {
    const w = this.world;
    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    const base: WalkStatus = {
      space: this.space.kind,
      x: this.px,
      y: this.py,
      angle: this.angle,
      pitch: this.pitch,
      gx,
      gy,
      roomId: -1,
      roomFn: '—',
      kit: '—',
      scErrors: 0,
      nearbyErrors: this.nearby.errors,
      liveFixtures: this.nearby.live,
      deadFixtures: this.nearby.dead,
      linksNearby: this.nearby.links,
      pendingUnstable: 0,
      seenChunks: 0,
      trigger: this.triggerLabel,
      vhs: this.vhs,
      soundOn: this.audio.enabled,
    };
    try {
      base.pendingUnstable = w.pendingUnstableChunks().length;
      const obs = (w.observation as unknown as { states?: Map<string, unknown> }).states;
      base.seenChunks = obs ? obs.size : 0;
    } catch {
      /* ignore */
    }
    if (this.space.kind === 'pocket' && this.space.pocket) {
      const p = this.space.pocket;
      const room = p.rooms.find((r) => r.id === this.roomIdAtReal(gx, gy));
      base.pocketId = p.id;
      base.pocketSize = p.size;
      base.pocketRooms = p.rooms.length;
      base.kit = p.kit;
      base.roomId = room?.id ?? -1;
      base.roomFn = room ? FUNCTION_SHORT[room.fn] : '—';
      base.roomArea = room?.area;
      base.ceiling = room?.ceiling;
    } else {
      const sc = this.currentSC;
      if (sc) {
        const info = w.getChunkAtCell(gx, gy);
        const room = sc.rooms.find((r) => r.id === w.roomIdAt(gx, gy));
        base.sx = info.sx;
        base.sy = info.sy;
        base.cx = info.cx;
        base.cy = info.cy;
        base.chunkStable = w.chunkStable(info.cx, info.cy);
        base.kit = sc.kit + (sc.kitMix ? ` + ${sc.kitMix.kit} ${(sc.kitMix.mix * 100).toFixed(0)}%` : '');
        base.copyDepth = sc.copyDepth;
        base.mutations = sc.copy.mutations;
        base.scErrors = sc.errors.length;
        base.roomId = room?.id ?? -1;
        base.roomFn = room ? FUNCTION_SHORT[room.fn] : '—';
        base.roomArea = room?.area;
        base.ceiling = room?.ceiling;
      }
    }
    this.renderHud(base);
    this.cb.onStatus(base);
  }

  private renderHud(s: WalkStatus): void {
    const lines: string[] = [];
    if (this.touchActive()) {
      // Touch screens get a short readout so the view stays visible on small phones.
      if (s.space === 'pocket') {
        lines.push(`<span class="k">POCKET</span> ${s.pocketSize}×${s.pocketSize} m · ${s.pocketRooms} rooms`);
        lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · room ${s.roomFn}`);
        lines.push(`hum <span class="k">${this.nearby.live}</span>/${this.nearby.dead}`);
      } else {
        lines.push(`<span class="k">SC</span> ${s.sx ?? '—'},${s.sy ?? '—'} · chunk ${s.cx ?? '—'},${s.cy ?? '—'}`);
        lines.push(`${s.kit} · hum <span class="k">${s.liveFixtures}</span>/${s.deadFixtures}`);
        lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · ${s.roomFn}${s.roomId >= 0 ? ` #${s.roomId}` : ''}${s.ceiling ? ` · ${s.ceiling.toFixed(1)} m` : ''}`);
        if (s.nearbyErrors > 0) lines.push(`<span class="bad">${s.nearbyErrors} error${s.nearbyErrors === 1 ? '' : 's'} near</span>`);
        if (s.pendingUnstable > 0) lines.push(`<span class="warn">${s.pendingUnstable} unstable due</span>`);
      }
      this.hudEl.innerHTML = lines.join('\n');
      return;
    }
    if (s.space === 'pocket') {
      lines.push(`<span class="k">POCKET</span> ${s.pocketSize}×${s.pocketSize} m · ${s.pocketRooms} rooms · kit ${s.kit}`);
      lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · cell ${s.gx},${s.gy} · room ${s.roomFn}${s.ceiling ? ` · ceil ${s.ceiling.toFixed(1)} m` : ''}`);
      lines.push(`hum <span class="k">${this.nearby.live}</span> live / ${this.nearby.dead} dead`);
    } else {
      lines.push(`<span class="k">SC</span> ${s.sx},${s.sy} · chunk ${s.cx},${s.cy} · <span class="k">${s.kit}</span> · depth ${s.copyDepth}`);
      lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · cell ${s.gx},${s.gy} · room ${s.roomFn}${s.roomId >= 0 ? ` #${s.roomId}` : ''} · ceil ${s.ceiling?.toFixed(1) ?? '—'} m`);
      const stableTxt = s.chunkStable ? 'stable' : '<span class="warn">unstable</span>';
      const muts = s.mutations && s.mutations.length ? `copy mutations: ${s.mutations.join(', ')}` : 'clean copy';
      lines.push(`chunk ${stableTxt} · ${muts}`);
      const errTxt = s.nearbyErrors > 0 ? `<span class="bad">${s.nearbyErrors} error${s.nearbyErrors === 1 ? '' : 's'} near</span>` : 'no errors near';
      lines.push(`hum <span class="k">${s.liveFixtures}</span> live / ${s.deadFixtures} dead · ${s.linksNearby} link${s.linksNearby === 1 ? '' : 's'} near · ${errTxt}`);
      if (s.pendingUnstable > 0) lines.push(`<span class="warn">${s.pendingUnstable} unstable chunk${s.pendingUnstable === 1 ? '' : 's'} due to shift</span>`);
    }
    this.hudEl.innerHTML = lines.join('\n');
  }

  private toast(msg: string, ms = 2800): void {
    this.toastEl.textContent = msg;
    this.toastEl.hidden = false;
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.hidden = true;
    }, ms);
  }

  /* ---------------- input ---------------- */

  private isTyping(e: Event): boolean {
    const t = e.target as HTMLElement | null;
    if (!t) return false;
    const tag = t.tagName;
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || t.isContentEditable;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.isTyping(e)) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'PageUp', 'PageDown'].includes(e.key)) e.preventDefault();
    if (e.repeat) return;
    if (k === 'Shift') {
      // Shift+Tab (focus navigation) and modifier chords must not toggle sprint.
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (!e.ctrlKey && !e.metaKey && !e.altKey && tag !== 'BUTTON' && tag !== 'A') this.toggleSprint();
      return;
    }
    this.keys.add(k);
    this.dirty = true;
    if (k === 'e') this.interact();
    if (k === 'v') this.setVhs(!this.vhs);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    this.keys.delete(k);
    this.dirty = true;
  };

  private onBlur = (): void => {
    this.resetInputs();
  };

  private onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  /** Coarse pointers get touch controls at once; any real touch also switches them on. */
  private detectTouchLayout(): void {
    let coarse = false;
    try {
      coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    } catch {
      coarse = false;
    }
    if (coarse) this.enableTouchUI(false);
  }

  /** Single source of truth for the touch layout: the wrap's `touch` class. */
  private touchActive(): boolean {
    return this.wrap.classList.contains('touch');
  }

  private enableTouchUI(showTip: boolean): void {
    const changed = !this.touchActive();
    this.wrap.classList.add('touch');
    if (changed) {
      // Recompute the trigger hint so it names the USE button instead of E.
      this.lastCellKey = '';
      this.lastHintShown = '';
      this.dirty = true;
    }
    if (showTip && !this.touchTipShown) {
      this.touchTipShown = true;
      this.toast('Drag the view to look · stick moves · RUN toggles sprint · USE interacts', 4200);
    }
  }

  private onPointerDetect = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') this.enableTouchUI(!this.touchTipShown);
  };

  private onCanvasClick = (): void => {
    // A tap on a touch screen must not try to lock the pointer.
    if (performance.now() - this.lastTouchAt < 800) return;
    if (document.pointerLockElement !== this.canvas) {
      try {
        const res = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
        if (res && typeof res.catch === 'function') res.catch(() => undefined);
      } catch {
        /* pointer lock may be unavailable (headless browsers) */
      }
    }
  };

  private onLockChange = (): void => {
    this.locked = document.pointerLockElement === this.canvas;
    const hint = document.getElementById('walkClickHint');
    if (hint) hint.style.opacity = this.locked ? '0' : '1';
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!this.locked) return;
    this.angle += e.movementX * MOUSE_SENS;
    this.pitch = clamp(this.pitch - e.movementY * MOUSE_SENS, -PITCH_LIMIT, PITCH_LIMIT);
    this.dirty = true;
  };

  /* Drag-to-look fallback (touch, or a mouse when pointer lock is not active). */

  private onCanvasPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') this.lastTouchAt = performance.now();
    if (e.pointerType === 'mouse' && (this.locked || e.button !== 0)) return;
    if (this.lookPointer !== null) return;
    this.lookPointer = e.pointerId;
    this.lastLookX = e.clientX;
    this.lastLookY = e.clientY;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  private onCanvasPointerMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.lookPointer || this.locked) return;
    const dx = e.clientX - this.lastLookX;
    const dy = e.clientY - this.lastLookY;
    this.lastLookX = e.clientX;
    this.lastLookY = e.clientY;
    if (dx === 0 && dy === 0) return;
    const sens = e.pointerType === 'touch' ? TOUCH_LOOK_SENS : MOUSE_SENS;
    this.angle += dx * sens;
    this.pitch = clamp(this.pitch - dy * sens, -PITCH_LIMIT, PITCH_LIMIT);
    this.dirty = true;
  };

  private onCanvasPointerEnd = (e: PointerEvent): void => {
    if (e.pointerId !== this.lookPointer) return;
    this.lookPointer = null;
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  /* Virtual stick (left thumb) and look drag (right thumb anywhere on the view). */

  private onStickDown = (e: PointerEvent): void => {
    if (!this.touchStick || this.stickPointer !== null) return;
    this.stickPointer = e.pointerId;
    try {
      this.touchStick.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    this.updateStick(e.clientX, e.clientY);
    e.preventDefault();
  };

  private onStickMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.stickPointer) return;
    this.updateStick(e.clientX, e.clientY);
    e.preventDefault();
  };

  private onStickUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.stickPointer) return;
    this.resetStick();
  };

  private updateStick(clientX: number, clientY: number): void {
    const base = this.touchStick;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const max = Math.max(8, rect.width / 2 - 8);
    let dx = (clientX - cx) / max;
    let dy = (clientY - cy) / max;
    const len = Math.hypot(dx, dy);
    if (len > 1) {
      dx /= len;
      dy /= len;
    }
    this.joyStrafe = dx;
    this.joyFwd = -dy;
    if (this.touchKnob) {
      const travel = Math.max(4, rect.width / 2 - 28);
      this.touchKnob.style.transform = `translate(-50%, -50%) translate(${(dx * travel).toFixed(1)}px, ${(dy * travel).toFixed(1)}px)`;
    }
    this.dirty = true;
  }

  private resetStick(): void {
    this.stickPointer = null;
    this.joyFwd = 0;
    this.joyStrafe = 0;
    if (this.touchKnob) this.touchKnob.style.transform = 'translate(-50%, -50%)';
  }

  /* ---------------- space helpers ---------------- */

  /** Shared preparation for a world super-chunk plan or a pocket plan. */
  private buildPrepared(
    plan: {
      kit: KitId;
      rooms: Room[];
      materialFamily: { lower: number; upper: number; blend: number };
      cellType: Uint8Array;
      roomId: Int16Array;
    },
    fixtures: Fixture[],
    props: Prop[],
    wears: WearMark[],
    size: number,
    ox: number,
    oy: number,
    pocket: boolean,
  ): Prepared {
    const kit = kitById(plan.kit);
    const N = size;
    let maxRoom = 0;
    for (const r of plan.rooms) maxRoom = Math.max(maxRoom, r.id);
    const fam = new Int16Array(maxRoom + 1);
    const ceil = new Float32Array(maxRoom + 1);
    ceil.fill(NOMINAL_CEIL);
    const { lower, upper, blend } = plan.materialFamily;
    const used = new Set<number>([0]);
    for (const r of plan.rooms) {
      let f = r.materialOverride;
      if (f === undefined) {
        f = blend <= 0.02 ? lower : blend >= 0.98 ? upper : hashNum(r.id * 7.13 + 1.7) < blend ? upper : lower;
      }
      f = Math.max(0, Math.min(4, f));
      fam[r.id] = f;
      ceil[r.id] = r.ceiling;
      used.add(f);
    }
    // Build textures only for the material families this plan actually uses.
    const tex: FamTextures[] = new Array(kit.families.length);
    for (const f of used) {
      const fd = kit.families[f];
      if (!fd) continue;
      tex[f] = {
        wall: getSurfaceTexture(fd.wall, 'wall'),
        floor: getSurfaceTexture(fd.floor, 'floor'),
        ceil: getSurfaceTexture(fd.ceiling, 'ceil'),
      };
    }
    // Fixture overlay: which ceiling cell holds which troffer, and each troffer's light tint.
    const nFix = fixtures.length;
    const fixIdx = new Int16Array(size * size);
    const fixR = new Float32Array(nFix);
    const fixG = new Float32Array(nFix);
    const fixB = new Float32Array(nFix);
    const fixLit = new Float32Array(nFix).fill(1);
    for (let i = 0; i < nFix; i++) {
      const f = fixtures[i];
      for (let dy = 0; dy < 2; dy++) {
        const lx = f.x;
        const ly = f.y + dy;
        if (lx < 0 || ly < 0 || lx >= size || ly >= size) continue;
        fixIdx[ly * size + lx] = i + 1;
      }
      const c = kelvinRGB(f.colorTemp);
      // Keep lamp colour variation without an orange cast: half-strength tint around white.
      fixR[i] = 0.55 + 0.45 * c[0];
      fixG[i] = (0.55 + 0.45 * c[1]) * (f.state === 'buzz' ? 0.97 : 1);
      fixB[i] = (0.55 + 0.45 * c[2]) * (f.state === 'buzz' ? 0.9 : 1);
    }

    // Bounce light: the room's ambient is tinted by the color of its wall, floor and ceiling.
    const ambR = new Float32Array(maxRoom + 1);
    const ambG = new Float32Array(maxRoom + 1);
    const ambB = new Float32Array(maxRoom + 1);
    ambR.fill(1);
    ambG.fill(1);
    ambB.fill(1);
    for (const r of plan.rooms) {
      const ft = tex[fam[r.id]];
      if (!ft) continue;
      let rl = 0;
      let gl = 0;
      let bl = 0;
      const add = (avg: RGB, w: number): void => {
        rl += S2L[avg[0] & 255] * w;
        gl += S2L[avg[1] & 255] * w;
        bl += S2L[avg[2] & 255] * w;
      };
      add(ft.wall.avg, 0.42);
      add(ft.floor.avg, 0.36);
      add(ft.ceil.avg, 0.22);
      const lum = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
      if (lum > 1e-4) {
        // Normalise to unit luminance, then mix halfway back to the warm fluorescent tint.
        const nr = (rl / lum) * 0.55 + AMB_R * 0.45;
        const ng = (gl / lum) * 0.55 + AMB_G * 0.45;
        const nb = (bl / lum) * 0.55 + AMB_B * 0.45;
        ambR[r.id] = nr;
        ambG[r.id] = ng;
        ambB[r.id] = nb;
      }
    }

    // Baked wear decals (damp patches, stains, worn paths, wall scuffs, mold).
    let wearFloor: Float32Array | null = null;
    let wearWet: Float32Array | null = null;
    let wearWall: Float32Array | null = null;
    let wearCeil: Float32Array | null = null;
    const stamp = (g: Float32Array, cx: number, cy: number, radius: number, intensity: number, seed: number): void => {
      const r = radius;
      const x0 = Math.max(0, Math.floor(cx - r));
      const x1 = Math.min(N - 1, Math.ceil(cx + r));
      const y0 = Math.max(0, Math.floor(cy - r));
      const y1 = Math.min(N - 1, Math.ceil(cy + r));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const d = Math.hypot(x - cx, y - cy);
          if (d >= r) continue;
          const fall = smoothstep(r, r * 0.3, d);
          const n = 0.55 + 0.75 * ihash(x * 7 + seed, y * 13 + seed * 3);
          const v = intensity * fall * n;
          const i = y * N + x;
          if (v > g[i]) g[i] = v > 1 ? 1 : v;
        }
      }
    };
    for (const w of wears) {
      const lx = w.cell % N;
      const ly = Math.floor(w.cell / N);
      if (lx < 0 || ly < 0 || lx >= N || ly >= N) continue;
      const seed = (lx * 31 + ly * 17) & 1023;
      if (w.kind === 'damp_patch' || w.kind === 'floor_stain' || w.kind === 'worn_path') {
        if (!wearFloor) wearFloor = new Float32Array(N * N);
        stamp(wearFloor, lx, ly, w.kind === 'worn_path' ? 2.6 : 1.9, w.intensity * (w.kind === 'worn_path' ? 0.6 : 1), seed);
        if (w.kind === 'damp_patch') {
          if (!wearWet) wearWet = new Float32Array(N * N);
          stamp(wearWet, lx, ly, 2.1, w.intensity * 0.95, seed + 5);
        }
      } else if (w.kind === 'ceiling_stain') {
        if (!wearCeil) wearCeil = new Float32Array(N * N);
        stamp(wearCeil, lx, ly, 2.1, w.intensity, seed);
      } else {
        // Wall scuffs and mold live on the wall cells around the marked cell.
        if (!wearWall) wearWall = new Float32Array(N * N);
        const isWall = (x: number, y: number): boolean => {
          if (x < 0 || y < 0 || x >= N || y >= N) return false;
          return plan.cellType[y * N + x] !== 0;
        };
        stamp(wearWall, lx, ly, 1.5, w.intensity * 0.9, seed);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          if (isWall(lx + dx, ly + dy)) stamp(wearWall, lx + dx, ly + dy, 1.35, w.intensity, seed + dx * 3 + dy * 7);
        }
        if (w.kind === 'mold') {
          if (!wearCeil) wearCeil = new Float32Array(N * N);
          stamp(wearCeil, lx, ly, 1.5, w.intensity * 0.7, seed + 11);
        }
      }
    }

    // Soft contact + directional prop shadows baked on a 2x grid (0.5 m cells).
    let shadow: Float32Array | null = null;
    const floorProps = props.filter((p) => p.place === 'floor' && p.defId !== 'stairs');
    if (floorProps.length) {
      const SN = N * 2;
      shadow = new Float32Array(SN * SN);
      const fixByRoom = new Map<number, Fixture[]>();
      for (const f of fixtures) {
        if (f.state === 'dead' || f.roomId < 0) continue;
        let list = fixByRoom.get(f.roomId);
        if (!list) {
          list = [];
          fixByRoom.set(f.roomId, list);
        }
        list.push(f);
      }
      const ellipse = (cx: number, cy: number, rx: number, ry: number, strength: number): void => {
        const x0 = Math.max(0, Math.floor(cx - rx * 1.15));
        const x1 = Math.min(SN - 1, Math.ceil(cx + rx * 1.15));
        const y0 = Math.max(0, Math.floor(cy - ry * 1.15));
        const y1 = Math.min(SN - 1, Math.ceil(cy + ry * 1.15));
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const dx = (x + 0.5 - cx) / rx;
            const dy = (y + 0.5 - cy) / ry;
            const d = Math.sqrt(dx * dx + dy * dy);
            if (d >= 1.15) continue;
            const v = smoothstep(1.15, 0.22, d) * strength;
            const i = y * SN + x;
            if (v > shadow![i]) shadow![i] = v;
          }
        }
      };
      for (const p of floorProps) {
        const def = propsData.catalog[p.defId];
        const h = def?.height ?? 1;
        const px = p.x + p.w / 2;
        const py = p.y + p.h / 2;
        const halfW = Math.max(0.3, Math.max(p.w, p.h) * 0.42);
        let dirX = 0;
        let dirY = 0;
        const list = fixByRoom.get(p.roomId);
        if (list && list.length) {
          let best = -1;
          let bd = 1e9;
          for (const f of list) {
            const ddx = px - (f.x + 0.5);
            const ddy = py - (f.y + 1.0);
            const d2 = ddx * ddx + ddy * ddy;
            if (d2 < bd) {
              bd = d2;
              best = Math.hypot(ddx, ddy) || 1;
              dirX = ddx / best;
              dirY = ddy / best;
            }
          }
        }
        // Soft key-light shadow thrown away from the nearest live fixture, lengthened by height.
        const off = 0.22 * h;
        const ex = (halfW + 0.34 + Math.abs(dirX) * h * 0.22) * 2;
        const ey = (halfW + 0.34 + Math.abs(dirY) * h * 0.22) * 2;
        ellipse((px + dirX * off) * 2, (py + dirY * off) * 2, ex, ey, 0.5 + Math.min(0.24, h * 0.06));
        // Tight contact occlusion right under the footprint.
        ellipse(px * 2, py * 2, halfW * 1.75, halfW * 1.75, 0.62);
      }
    }

    return {
      pocket,
      ox,
      oy,
      size,
      kitId: plan.kit,
      cellType: plan.cellType,
      roomId: plan.roomId,
      fam,
      ceil,
      tex,
      fixtures,
      fixIdx,
      fixR,
      fixG,
      fixB,
      fixLit,
      ambR,
      ambG,
      ambB,
      wearFloor,
      wearWet,
      wearWall,
      wearCeil,
      shadow,
    };
  }

  private getPrep(sc: SuperChunk): Prepared {
    const hit = this.prepCache.get(sc);
    if (hit) return hit;
    const p = this.buildPrepared(sc, sc.dressing.fixtures, sc.dressing.props, sc.dressing.wears, 128, sc.sx * 128, sc.sy * 128, false);
    this.prepCache.set(sc, p);
    return p;
  }

  private buildPocketPrep(pocket: Pocket): Prepared {
    return this.buildPrepared(pocket, pocket.fixtures, pocket.props, pocket.wears, pocket.size, 0, 0, true);
  }

  private scKey(sx: number, sy: number): string {
    return `${sx},${sy}`;
  }

  /** A background plan arrived: keep it if it belongs to the walker's 3x3 neighbourhood. */
  private onScReady(sc: SuperChunk): void {
    if (this.space.kind !== 'world' || !Number.isFinite(this.gridSx)) return;
    const dx = sc.sx - this.gridSx;
    const dy = sc.sy - this.gridSy;
    // Plans loaded for the map or another view are ignored here; they must not push ours out.
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return;
    // Refresh the World's cache order so getChunk never has to rebuild a nearby plan.
    this.world.adoptSuperChunk(sc);
    const prep = this.getPrep(sc);
    const key = this.scKey(sc.sx, sc.sy);
    this.preps.delete(key);
    this.preps.set(key, prep);
    while (this.preps.size > 24) {
      const first = this.preps.keys().next().value;
      if (first === undefined) break;
      this.preps.delete(first);
    }
    this.refreshOverrides();
    this.prepGrid[(dy + 1) * 3 + (dx + 1)] = prep;
    if (dx === 0 && dy === 0) this.setCurrentSc(sc, prep);
    this.dirty = true;
  }

  /** Build one super-chunk on this thread. Used only at spawn, pocket return and explicit jumps. */
  private loadScNow(sx: number, sy: number): Prepared | null {
    const key = this.scKey(sx, sy);
    const hit = this.preps.get(key);
    if (hit) return hit;
    let sc: SuperChunk | null = this.loader ? this.loader.peek(sx, sy) : null;
    if (!sc) {
      try {
        sc = this.world.getSuperChunk(sx, sy);
      } catch (err) {
        console.warn('walk: super-chunk failed', sx, sy, err);
        return null;
      }
    }
    const prep = this.getPrep(sc);
    this.preps.set(key, prep);
    return prep;
  }

  /** The 9 super-chunks around the player, with the centre first. */
  private currentWanted(): Map<string, number> {
    const wanted = new Map<string, number>();
    if (this.space.kind !== 'world' || !Number.isFinite(this.gridSx)) return wanted;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        wanted.set(this.scKey(this.gridSx + dx, this.gridSy + dy), Math.abs(dx) + Math.abs(dy));
      }
    }
    return wanted;
  }

  private issueWanted(): void {
    if (this.space.kind === 'world') this.loader?.setWanted('walk', this.currentWanted());
  }

  private setCurrentSc(sc: SuperChunk, prep: Prepared): void {
    const key = this.scKey(sc.sx, sc.sy);
    this.currentSC = sc;
    this.currentPrep = prep;
    if (this.brightScKey !== key) {
      this.brightScKey = key;
      this.computeBrightness(sc.rooms, sc.dressing.fixtures);
      const cueKey = `sc:${key},${sc.attempt}`;
      if (sc.dressing.cues.length && !this.announced.has(cueKey)) {
        this.announced.add(cueKey);
        this.toast(CUE_TEXT[sc.dressing.cues[0].kind] ?? 'A sound carries through the rooms.');
      }
    }
  }

  private ensureGrid(gx: number, gy: number): void {
    if (this.space.kind !== 'world') return;
    // Alcove overrides can change outside the walker (map "step unstable" while Walk is paused).
    if (this.overrideVer !== this.world.overrideVersion) {
      this.overrideVer = this.world.overrideVersion;
      this.refreshOverrides();
      this.dirty = true;
    }
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    if (sx === this.gridSx && sy === this.gridSy) return;
    this.gridSx = sx;
    this.gridSy = sy;
    // The player's own super-chunk is always available: crossing into it never waits on a worker.
    this.loadScNow(sx, sy);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nsx = sx + dx;
        const nsy = sy + dy;
        const key = this.scKey(nsx, nsy);
        let prep = this.preps.get(key) ?? null;
        if (!prep) {
          // A neighbour can already sit in the loader or World cache (after map use, for example).
          // Take it over instead of showing dark until a worker delivers it again.
          const sc = this.loader?.peek(nsx, nsy) ?? this.world.peekSuperChunk(nsx, nsy) ?? null;
          if (sc) {
            this.world.adoptSuperChunk(sc);
            prep = this.getPrep(sc);
            this.preps.set(key, prep);
          }
        }
        this.prepGrid[(dy + 1) * 3 + (dx + 1)] = prep;
      }
    }
    while (this.preps.size > 24) {
      const first = this.preps.keys().next().value;
      if (first === undefined) break;
      this.preps.delete(first);
    }
    this.issueWanted();
    const curPrep = this.prepGrid[4];
    const curSc = this.world.peekSuperChunk(sx, sy) ?? this.loader?.peek(sx, sy) ?? null;
    if (curPrep && curSc) {
      this.setCurrentSc(curSc, curPrep);
    } else {
      this.currentSC = null;
      this.currentPrep = null;
    }
    this.refreshOverrides();
    this.dirty = true;
  }

  /** Cache the world's delta grid overrides (unstable alcoves) for the nearby super-chunks. */
  private refreshOverrides(): void {
    this.overrides.clear();
    if (this.space.kind !== 'world' || !Number.isFinite(this.gridSx)) return;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const sc = this.world.peekSuperChunk(this.gridSx + dx, this.gridSy + dy) ?? this.loader?.peek(this.gridSx + dx, this.gridSy + dy) ?? null;
        if (!sc) continue;
        for (const o of this.world.overridesInSuperChunk(sc.sx, sc.sy)) {
          this.overrides.set(ovKey(o.gx, o.gy), { type: o.type, roomId: o.roomId });
        }
      }
    }
  }

  private computeBrightness(rooms: Room[], fixtures: Array<{ roomId: number; state: LightState }>): void {
    let maxId = -1;
    for (const r of rooms) if (r.id > maxId) maxId = r.id;
    const sum = new Float32Array(maxId + 1);
    const cnt = new Float32Array(maxId + 1);
    for (const f of fixtures) {
      if (f.roomId < 0 || f.roomId > maxId) continue;
      sum[f.roomId] += LIGHT_WEIGHTS[f.state] ?? 0.85;
      cnt[f.roomId]++;
    }
    const out = new Float32Array(maxId + 1);
    for (let i = 0; i <= maxId; i++) out[i] = cnt[i] > 0 ? sum[i] / cnt[i] : 0.82;
    this.bright = out;
  }

  /** Prepared context for a world cell; never returns null (void context is solid). */
  private prepForCell(gx: number, gy: number): Prepared {
    const pk = this.pocketPrep;
    if (pk) return gx >= 0 && gy >= 0 && gx < pk.size && gy < pk.size ? pk : this.voidPrep;
    const ix = (gx >> 7) - this.gridSx + 1;
    const iy = (gy >> 7) - this.gridSy + 1;
    if (ix < 0 || ix > 2 || iy < 0 || iy > 2) return this.voidPrep;
    return this.prepGrid[iy * 3 + ix] ?? this.voidPrep;
  }

  /** True when a world/pocket cell is open floor (takes delta overrides into account). */
  private cellIsFloor(gx: number, gy: number): boolean {
    const prep = this.prepForCell(gx, gy);
    if (prep === this.voidPrep) return false;
    const li = (gy - prep.oy) * prep.size + (gx - prep.ox);
    if (li < 0 || li >= prep.cellType.length) return false;
    if (this.overrides.size) {
      const ov = this.overrides.get(ovKey(gx, gy));
      if (ov) return ov.type === 0;
    }
    return prep.cellType[li] === 0;
  }

  private cellTypeReal(x: number, y: number): number {
    const gx = Math.floor(x);
    const gy = Math.floor(y);
    const pk = this.pocketPrep;
    if (pk) {
      if (gx < 0 || gy < 0 || gx >= pk.size || gy >= pk.size) return 1;
      return pk.cellType[gy * pk.size + gx];
    }
    const ix = (gx >> 7) - this.gridSx + 1;
    const iy = (gy >> 7) - this.gridSy + 1;
    if (ix < 0 || ix > 2 || iy < 0 || iy > 2) return 1;
    const prep = this.prepGrid[iy * 3 + ix];
    if (!prep) return 1;
    if (this.overrides.size) {
      const ov = this.overrides.get(ovKey(gx, gy));
      if (ov) return ov.type;
    }
    return prep.cellType[(gy & 127) * 128 + (gx & 127)];
  }

  private roomIdAtReal(gx: number, gy: number): number {
    const p = this.space.kind === 'pocket' ? this.space.pocket : null;
    if (p) {
      if (gx < 0 || gy < 0 || gx >= p.size || gy >= p.size) return -1;
      return p.roomId[gy * p.size + gx];
    }
    const prep = this.prepForCell(gx, gy);
    if (prep === this.voidPrep) return -1;
    if (this.overrides.size) {
      const ov = this.overrides.get(ovKey(gx, gy));
      if (ov) return ov.roomId;
    }
    return prep.roomId[(gy & 127) * 128 + (gx & 127)];
  }

  private collides(x: number, y: number): boolean {
    const r = 0.2;
    return (
      this.cellTypeReal(x - r, y - r) !== 0 ||
      this.cellTypeReal(x + r, y - r) !== 0 ||
      this.cellTypeReal(x - r, y + r) !== 0 ||
      this.cellTypeReal(x + r, y + r) !== 0
    );
  }

  private cellCenterWorld(sx: number, sy: number, localCell: number): [number, number] {
    return [sx * 128 + (localCell % 128) + 0.5, sy * 128 + Math.floor(localCell / 128) + 0.5];
  }

  private enterPocket(p: Pocket, linkId: string, kind: string): void {
    this.space = { kind: 'pocket', pocket: p };
    this.overrides.clear();
    this.loader?.clearWanted('walk');
    this.pocketPrep = this.buildPocketPrep(p);
    this.currentPrep = this.pocketPrep;
    this.computeBrightness(p.rooms, p.fixtures);
    const cell = p.arriveCell;
    this.px = (cell % p.size) + 0.5;
    this.py = Math.floor(cell / p.size) + 0.5;
    this.pitch = 0;
    this.activeLinkId = linkId;
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.lastCellKey = '';
    this.dirty = true;
    const cueKey = `pk:${p.id}`;
    if (p.cues && p.cues.length && !this.announced.has(cueKey)) {
      this.announced.add(cueKey);
      this.toast(CUE_TEXT[p.cues[0].kind] ?? 'A sound carries through the rooms.');
    }
    this.toast(`Entered ${kind} pocket · ${p.rooms.length} rooms · ${p.size} × ${p.size} m`);
  }

  private leavePocketToWorld(sx: number, sy: number, localCell: number): void {
    this.space = { kind: 'world' };
    this.pocketPrep = null;
    this.currentPrep = null;
    this.currentSC = null;
    const [wx, wy] = this.cellCenterWorld(sx, sy, localCell);
    this.px = wx;
    this.py = wy;
    this.pitch = 0;
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.prepGrid.fill(null);
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.lastCellKey = '';
    this.dirty = true;
    this.ensureGrid(Math.floor(wx), Math.floor(wy));
  }

  private interact(): void {
    if (this.space.kind === 'world') {
      const tr = this.trigger;
      if (!tr) return;
      this.world.useLink(tr.linkId);
      if (tr.destSpace.kind === 'pocket') {
        const p = this.world.getPocket(tr.destSpace.pocketId);
        if (!p) {
          this.toast('Link did not resolve to a pocket.');
          return;
        }
        this.enterPocket(p, tr.linkId, tr.link.kind);
      } else if (tr.destWorld) {
        this.leavePocketToWorld(tr.destWorld.sx, tr.destWorld.sy, tr.destWorld.cell);
        this.toast(`${tr.link.kind}: the loop closes on itself.`);
      }
    } else if (this.space.kind === 'pocket' && this.pocketReturn && this.activeLinkId) {
      const link = this.world.getLink(this.activeLinkId);
      this.world.useLink(this.activeLinkId);
      if (!link) return;
      const worldEnd = link.a.space === 'world' ? link.a : link.b.space === 'world' ? link.b : null;
      if (worldEnd && worldEnd.sx !== undefined && worldEnd.sy !== undefined && worldEnd.arrive.length) {
        this.leavePocketToWorld(worldEnd.sx, worldEnd.sy, worldEnd.arrive[0]);
        this.toast(`Back through the ${link.kind} to the world.`);
      }
    }
  }

  /** Trigger lookup runs only when the player's cell (or space) changes. */
  private updateTrigger(): void {
    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    let key: string;
    if (this.space.kind === 'world') {
      const info = this.world.getChunkAtCell(gx, gy);
      key = `w:${info.sx},${info.sy}:${info.cell}`;
      if (key === this.lastCellKey) return;
      this.lastCellKey = key;
      const tr = this.world.findTriggerWorld(info.sx, info.sy, info.cell);
      this.trigger = tr;
      if (tr) {
        const dest = tr.destSpace.kind === 'pocket' ? `pocket ${tr.link.b.pocketId?.split(':').slice(-1)[0] ?? ''}` : 'another room';
        const useKey = this.touchActive() ? 'USE' : 'E';
        this.triggerLabel = tr.link.taggedError
          ? `${useKey} · use corrupted ${tr.link.kind} → ${dest}`
          : `${useKey} · ${tr.link.kind === 'stairs' ? `climb ${tr.link.flights ?? 1} flight${(tr.link.flights ?? 1) > 1 ? 's' : ''}` : `use ${tr.link.kind}`} → ${dest}`;
      } else {
        this.triggerLabel = null;
      }
    } else {
      const p = this.space.pocket;
      const cell = gy * p.size + gx;
      key = `p:${p.id}:${cell}`;
      if (key === this.lastCellKey) return;
      this.lastCellKey = key;
      const back = p.returnCells.includes(cell);
      this.pocketReturn = back;
      this.trigger = null;
      this.triggerLabel = back ? `${this.touchActive() ? 'USE' : 'E'} · return to the world` : null;
    }
    this.syncHint();
  }

  /** Touch the hint element only when its text changes. */
  private syncHint(): void {
    const label = this.triggerLabel ?? '';
    if (label === this.lastHintShown) return;
    this.lastHintShown = label;
    if (label) {
      this.hintEl.textContent = label;
      this.hintEl.hidden = false;
    } else {
      this.hintEl.hidden = true;
    }
  }

  /* ---------------- update ---------------- */

  private loop = (t: number): void => {
    if (!this.running) return;
    const dt = Math.min(0.05, Math.max(0.001, (t - this.lastT) / 1000));
    this.lastT = t;
    this.time += dt;
    this.update(dt);
    // Full frame rate while something moves; an idle view ticks slowly for flicker and audio.
    if (this.dirty || this.lastRenderT < 0 || this.time - this.lastRenderT >= 0.12) {
      this.dirty = false;
      this.lastRenderT = this.time;
      this.render();
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  private update(dt: number): void {
    const k = this.keys;
    const turn = (k.has('ArrowLeft') ? -1 : 0) + (k.has('ArrowRight') ? 1 : 0);
    if (turn) {
      this.angle += turn * 2.15 * dt;
      this.dirty = true;
    }
    let look = 0;
    if (k.has('PageUp')) look += 1;
    if (k.has('PageDown')) look -= 1;
    if (look) {
      this.pitch = clamp(this.pitch + look * KEY_LOOK_RATE * dt, -PITCH_LIMIT, PITCH_LIMIT);
      this.dirty = true;
    }

    let fwd = this.joyFwd;
    let strafe = this.joyStrafe;
    if (k.has('w') || k.has('ArrowUp')) fwd += 1;
    if (k.has('s') || k.has('ArrowDown')) fwd -= 1;
    if (k.has('d')) strafe += 1;
    if (k.has('a')) strafe -= 1;
    if (fwd > 1) fwd = 1;
    else if (fwd < -1) fwd = -1;
    if (strafe > 1) strafe = 1;
    else if (strafe < -1) strafe = -1;
    const speed = this.sprint ? 5.4 : 3.0;

    const dirX = Math.cos(this.angle);
    const dirY = Math.sin(this.angle);
    const rightX = -dirY;
    const rightY = dirX;
    let mx = (dirX * fwd + rightX * strafe) * speed * dt;
    let my = (dirY * fwd + rightY * strafe) * speed * dt;
    const mag = Math.hypot(mx, my);
    if (mag > 0) {
      const scale = Math.min(1, (speed * dt) / mag);
      mx *= scale;
      my *= scale;
      const nx = this.px + mx;
      const ny = this.py + my;
      let moved = false;
      if (!this.collides(nx, this.py)) {
        this.px = nx;
        moved = true;
      }
      if (!this.collides(this.px, ny)) {
        this.py = ny;
        moved = true;
      }
      if (moved) {
        this.bobPhase += mag * 6.4;
        this.bob = Math.sin(this.bobPhase) * 1.25;
        this.dirty = true;
      }
    } else {
      this.bob *= Math.max(0, 0.9 - dt * 8);
    }

    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    if (this.space.kind === 'world') {
      this.ensureGrid(gx, gy);
      this.obsTimer += dt;
      if (this.obsTimer >= 0.15) {
        this.obsTimer = 0;
        try {
          this.world.updateObservation({ x: this.px, y: this.py, angle: this.angle, fov: FOV, range: 64 });
        } catch (err) {
          console.warn('observation update failed', err);
        }
      }
      this.stepTimer += dt;
      if (this.stepTimer >= 2.4) {
        this.stepTimer = 0;
        try {
          // At most two changes per step: a far map view can leave many chunks due at once.
          const res = this.world.stepUnstable(2);
          if (res.length) {
            this.refreshOverrides();
            this.dirty = true;
            this.toast(res.length === 1 ? 'Something small changed out of sight.' : `${res.length} small things changed out of sight.`);
          }
        } catch (err) {
          console.warn('unstable step failed', err);
        }
      }
    }
    this.updateTrigger();

    this.statusTimer += dt;
    if (this.statusTimer >= 0.2) {
      this.statusTimer = 0;
      this.callbacksStatus();
    }
  }

  /* ---------------- sprite gathering & lighting ---------------- */

  private lightForRoom(roomId: number, prep: Prepared): number {
    if (prep !== this.currentPrep) return 0.95;
    const b = this.bright;
    return roomId >= 0 && roomId < b.length ? b[roomId] : 0.82;
  }

  /** Flicker target: most steps are fully lit; a rare step dims the lamp briefly. */
  private flickerTarget(prep: Prepared, f: Fixture): number {
    const step = Math.floor(this.time * 2.15 + f.phase * 3.7);
    const h = ihash(((prep.ox + f.x) & 4095) * 131 + ((prep.oy + f.y) & 4095), step + Math.floor(f.phase * 17));
    return h < 0.085 ? 0.16 : 1;
  }

  private collectSprites(dt: number): { sprites: Sprite[]; voices: AudioVoice[] } {
    const sprites: Sprite[] = [];
    const voices: AudioVoice[] = [];
    const audioOn = this.audio.enabled;
    const px = this.px;
    const py = this.py;
    const maxD2 = MAX_DIST * MAX_DIST;
    const near = (x: number, y: number): boolean => {
      const dx = x - px;
      const dy = y - py;
      return dx * dx + dy * dy < maxD2;
    };
    const camDirX = Math.cos(this.angle);
    const camDirY = Math.sin(this.angle);

    let scErrorsNear = 0;
    let linksNear = 0;
    let live = 0;
    let dead = 0;
    const cands: LightCand[] = [];

    const addFixture = (prep: Prepared, ox: number, oy: number, f: Fixture): void => {
      const x = ox + f.x + 0.5;
      const y = oy + f.y + 1.0;
      const ddx = x - px;
      const ddy = y - py;
      const d2 = ddx * ddx + ddy * ddy;
      if (d2 > maxD2) return;
      if (audioOn) voices.push({ x, y, state: f.state, phase: f.phase });
      const idx = prep.fixIdx[f.y * prep.size + f.x] - 1;
      const ceil = prep.ceil[f.roomId] || NOMINAL_CEIL;
      const light = this.lightForRoom(f.roomId, prep);
      if (f.state === 'dead') {
        dead++;
        if (idx >= 0) prep.fixLit[idx] = 0;
        return;
      }
      live++;
      let lit = 1;
      if (f.state === 'flicker') {
        const key = ((prep.ox + f.x) & 1023) * 4096 + ((prep.oy + f.y) & 1023) * 4 + (f.roomId & 3);
        const target = this.flickerTarget(prep, f);
        let cur = this.flicker.get(key);
        if (cur === undefined) cur = target;
        cur += (target - cur) * Math.min(1, dt * 12);
        if (Math.abs(target - cur) < 0.004) cur = target;
        this.flicker.set(key, cur);
        lit = cur;
      }
      if (idx >= 0) prep.fixLit[idx] = lit;
      if (d2 > 30 * 30) return;
      const fr = idx >= 0 ? prep.fixR[idx] : 1;
      const fg = idx >= 0 ? prep.fixG[idx] : 1;
      const fb = idx >= 0 ? prep.fixB[idx] : 1;
      const dist = Math.sqrt(d2);
      // Prefer lights ahead of the camera so the room in view keeps its lamps.
      const facing = (ddx * camDirX + ddy * camDirY) / Math.max(0.5, dist);
      const score = dist * (facing > -0.15 ? 1 : 2.4);
      cands.push({
        prep,
        rid: f.roomId,
        x,
        y,
        z: ceil - 0.42,
        r: fr,
        g: fg,
        b: fb,
        i: LIGHT_INTEN * lit * (0.86 + 0.14 * light),
        score,
      });
    };

    const addProp = (
      prep: Prepared,
      ox: number,
      oy: number,
      p: { defId: string; x: number; y: number; w: number; h: number; place: 'floor' | 'wall'; z?: number; tag: string; roomId: number },
    ): void => {
      const def = propsData.catalog[p.defId];
      const x = ox + p.x + p.w / 2;
      const y = oy + p.y + p.h / 2;
      if (!near(x, y)) return;
      const light = this.lightForRoom(p.roomId, prep);
      let zBase: number;
      let zTop: number;
      let halfW: number;
      if (p.place === 'wall') {
        const c = p.z ?? def?.z ?? 1.8;
        const hh = def?.height ?? 0.45;
        zBase = c - hh / 2;
        zTop = c + hh / 2;
        halfW = 0.45;
      } else {
        zBase = 0;
        zTop = def?.height ?? 1;
        halfW = Math.max(0.28, Math.max(p.w, p.h) * 0.4);
      }
      const tex = propTexture(p.defId, halfW * 2, zTop - zBase);
      let em = 0;
      let bloom = 0;
      let tint: RGB = [1, 1, 1];
      if (p.defId === 'exit_sign') {
        em = 2.2;
        bloom = 1.0;
        tint = [0.36, 1.0, 0.56];
      } else if (p.defId === 'lcd_monitor') {
        em = 1.7;
        bloom = 0.8;
        tint = [0.72, 0.9, 1.0];
      } else if (p.defId === 'led_work_light') {
        em = 2.1;
        bloom = 0.9;
        tint = [1.0, 0.98, 0.9];
      } else if (p.tag === 'anachronism') {
        em = 1.5;
        bloom = 0.5;
        tint = [0.75, 0.95, 1.0];
      } else if (p.tag !== 'normal') {
        // Error props are tinted so the error layer reads at a glance.
        tint = [1.2, 0.74, 0.94];
      }
      // Thin translucent props scatter light through their leaves / plastic / bottle.
      let sss: RGB | null = null;
      if (p.defId === 'potted_plant' || p.defId === 'planter_box') sss = [0.42, 0.78, 0.3];
      else if (p.defId === 'pool_chair' || p.defId === 'lounge_chair') sss = [0.95, 0.88, 0.74];
      else if (p.defId === 'water_cooler') sss = [0.72, 0.9, 1.0];
      sprites.push({ x, y, zBase, zTop, halfW, tex, em, bloom, tint, light, sss, prep, rid: p.roomId });
    };

    if (this.space.kind === 'world') {
      const pcx = floorDiv(Math.floor(px), 32);
      const pcy = floorDiv(Math.floor(py), 32);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const cx = pcx + dx;
          const cy = pcy + dy;
          // The 3x3 prepared grid is authoritative: it holds the plans this frame renders.
          const ix = (cx >> 2) - this.gridSx + 1;
          const iy = (cy >> 2) - this.gridSy + 1;
          if (ix < 0 || ix > 2 || iy < 0 || iy > 2) continue;
          const prep = this.prepGrid[iy * 3 + ix];
          if (!prep) continue;
          let view;
          try {
            view = this.world.getChunk(cx, cy);
          } catch {
            continue;
          }
          const ox = view.sx * 128;
          const oy = view.sy * 128;
          for (const f of view.fixtures) addFixture(prep, ox, oy, f);
          for (const p of view.props) addProp(prep, ox, oy, p);
          linksNear += view.links.length;
        }
      }
      const sc = this.currentSC;
      if (sc) {
        for (const e of sc.errors) {
          const ex = sc.sx * 128 + e.lx + 0.5;
          const ey = sc.sy * 128 + e.ly + 0.5;
          if (near(ex, ey)) scErrorsNear++;
        }
        const seenLinks = new Set<string>();
        for (const l of sc.links) {
          const end = l.a.space === 'world' ? l.a : l.b;
          if (!end.trigger.length) continue;
          const cx = sc.sx * 128 + (end.trigger[0] % 128) + 0.5;
          const cy = sc.sy * 128 + Math.floor(end.trigger[0] / 128) + 0.5;
          if (near(cx, cy) && !seenLinks.has(l.id)) {
            seenLinks.add(l.id);
            linksNear++;
          }
        }
        for (const a of sc.actorSlots) {
          const ax = sc.sx * 128 + a.x + 0.5;
          const ay = sc.sy * 128 + a.y + 0.5;
          if (near(ax, ay)) {
            sprites.push({ x: ax, y: ay, zBase: 0, zTop: 1.74, halfW: 0.27, tex: actorTexture(), em: 0, bloom: 0, tint: [1, 1, 1], light: 0.55, sss: null, prep: null, rid: -1 });
          }
        }
      }
    } else {
      const p = this.space.pocket;
      if (p) {
        const prep = this.pocketPrep!;
        for (const f of p.fixtures) addFixture(prep, 0, 0, f);
        for (const pr of p.props) addProp(prep, 0, 0, pr);
        for (const c of p.returnCells) {
          const cx = (c % p.size) + 0.5;
          const cy = Math.floor(c / p.size) + 0.5;
          if (near(cx, cy)) linksNear++;
        }
      }
    }

    // Keep the closest, most in-view lights for this frame.
    cands.sort((a, b) => a.score - b.score);
    const nl = Math.min(MAX_LIGHTS, cands.length);
    this.lightCount = nl;
    for (let i = 0; i < nl; i++) {
      const c = cands[i];
      this.lPrep[i] = c.prep;
      this.lRid[i] = c.rid;
      this.lX[i] = c.x;
      this.lY[i] = c.y;
      this.lZ[i] = c.z;
      this.lCr[i] = c.r;
      this.lCg[i] = c.g;
      this.lCb[i] = c.b;
      this.lI[i] = c.i;
    }
    if (this.flicker.size > 400) this.flicker.clear();
    this.nearby = { errors: scErrorsNear, links: linksNear, live, dead };
    return { sprites, voices };
  }

  /* ---------------- rendering ---------------- */

  private render(): void {
    const ctx = this.ctx;
    const img = this.img;
    if (!img) return;
    const W = this.W;
    const H = this.H;
    const buf = this.buf;
    const zbuf = this.zbuf;
    const lin = this.lin;
    const px = this.px;
    const py = this.py;
    const frameDt = Math.min(0.25, Math.max(0.001, this.time - this.lastRenderT));

    const dirX = Math.cos(this.angle);
    const dirY = Math.sin(this.angle);
    const tanHalf = Math.tan(FOV / 2);
    const planeX = -dirY * tanHalf;
    const planeY = dirX * tanHalf;
    const f = W / 2 / tanHalf;
    const horizon = H / 2 + this.bob + Math.tan(this.pitch) * f;
    const stepH = (2 * tanHalf) / W;

    // Sprite and light gathering comes first: the ceiling pass draws the troffer panels from the
    // fixture overlay and lit levels this fills in.
    const { sprites, voices } = this.collectSprites(frameDt);
    // Start every pixel at the lit haze colour: anything beyond the draw distance or outside the
    // generated world reads as fog instead of a black hole.
    for (let i = 0; i < lin.length; i += 3) {
      lin[i] = HAZE_R;
      lin[i + 1] = HAZE_G;
      lin[i + 2] = HAZE_B;
    }
    const bloomW = this.bloomW;
    const bloomH = this.bloomH;
    const bloomA = this.bloomA;
    const bloomB = this.bloomB;
    bloomA.fill(0);

    const nL = this.lightCount;
    const lPrep = this.lPrep;
    const lRid = this.lRid;
    const lX = this.lX;
    const lY = this.lY;
    const lZ = this.lZ;
    const lCr = this.lCr;
    const lCg = this.lCg;
    const lCb = this.lCb;
    const lI = this.lI;

    // Per-room light index lists: each pixel only loops the fixtures that belong to its room.
    const byPrep = new Map<Prepared, Map<number, number[]>>();
    for (let i = 0; i < nL; i++) {
      const pr = lPrep[i];
      if (!pr) continue;
      let m = byPrep.get(pr);
      if (!m) {
        m = new Map();
        byPrep.set(pr, m);
      }
      const rid0 = lRid[i];
      let list = m.get(rid0);
      if (!list) {
        list = [];
        m.set(rid0, list);
      }
      list.push(i);
    }

    // Direct light at a point: diffuse light from the fixtures of the point's own room lands in
    // out[0..2], their specular highlights (roughness-driven, Fresnel-weighted) in out[3..5],
    // fixture light scattered into the volumetric haze in out[6..8] and the Fresnel term in
    // out[9]. Ambient is added by the caller so it can be scaled by AO and albedo.
    const shade = (
      wx: number,
      wy: number,
      wz: number,
      nx: number,
      ny: number,
      nz: number,
      vx: number,
      vy: number,
      vz: number,
      gloss: number,
      specScale: number,
      list: number[] | undefined,
      out: Float32Array,
    ): void => {
      let lr = 0;
      let lg = 0;
      let lb = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let tr = 0;
      let tg = 0;
      let tb = 0;
      const doSpec = gloss > 0.05;
      // Schlick Fresnel; grazing surfaces catch more highlight and rim light.
      const ndv = nx * vx + ny * vy + nz * vz;
      const om = 1 - (ndv > 1 ? 1 : ndv < 0 ? 0 : ndv);
      const om2 = om * om;
      const fres = om2 * om2 * om;
      const fresMul = 0.85 + 0.9 * (FRESNEL_F0 + (1 - FRESNEL_F0) * fres);
      if (list) {
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          const dx = lX[i] - wx;
          const dy = lY[i] - wy;
          const dz = lZ[i] - wz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > LIGHT_CUT) continue;
          const cr = lCr[i];
          const cg = lCg[i];
          const cb = lCb[i];
          // Light scattered into the haze along the view ray does not depend on the normal.
          const sc = (lI[i] * SCAT_GAIN) / (1 + d2 * SCAT_K);
          tr += cr * sc;
          tg += cg * sc;
          tb += cb * sc;
          const dot = dx * nx + dy * ny + dz * nz;
          if (dot <= 0) continue;
          const inv = 1 / Math.sqrt(d2);
          const ndl = dot * inv;
          const att = lI[i] / (1 + d2 * LIGHT_K);
          const df = att * ndl;
          lr += cr * df;
          lg += cg * df;
          lb += cb * df;
          if (doSpec && i < SPEC_LIGHTS) {
            const hx = dx * inv + vx;
            const hy = dy * inv + vy;
            const hz = dz * inv + vz;
            const hl = 1 / Math.sqrt(hx * hx + hy * hy + hz * hz);
            const ndh = (nx * hx + ny * hy + nz * hz) * hl;
            if (ndh > 0) {
              const s2 = ndh * ndh;
              const s4 = s2 * s2;
              const s8 = s4 * s4;
              const s16 = s8 * s8;
              const s32 = s16 * s16;
              const s64 = s32 * s32;
              const p = s16 + (s64 - s16) * gloss;
              const sp = p * gloss * specScale * att * 1.7 * fresMul;
              sr += cr * sp;
              sg += cg * sp;
              sb += cb * sp;
            }
          }
        }
      }
      out[0] = lr;
      out[1] = lg;
      out[2] = lb;
      out[3] = sr;
      out[4] = sg;
      out[5] = sb;
      out[6] = tr;
      out[7] = tg;
      out[8] = tb;
      out[9] = fres;
    };
    const lightList = (prep: Prepared, rid: number): number[] | undefined => {
      const m = byPrep.get(prep);
      return m ? m.get(rid) : undefined;
    };

    /* ----- pass 1: wall columns (DDA, textured and lit) ----- */

    for (let x = 0; x < W; x++) {
      const camX = (2 * (x + 0.5)) / W - 1;
      const rayX = dirX + planeX * camX;
      const rayY = dirY + planeY * camX;
      let mapX = Math.floor(px);
      let mapY = Math.floor(py);
      const deltaX = rayX === 0 ? 1e30 : Math.abs(1 / rayX);
      const deltaY = rayY === 0 ? 1e30 : Math.abs(1 / rayY);
      let stepX: number;
      let stepY: number;
      let sideDistX: number;
      let sideDistY: number;
      if (rayX < 0) {
        stepX = -1;
        sideDistX = (px - mapX) * deltaX;
      } else {
        stepX = 1;
        sideDistX = (mapX + 1 - px) * deltaX;
      }
      if (rayY < 0) {
        stepY = -1;
        sideDistY = (py - mapY) * deltaY;
      } else {
        stepY = 1;
        sideDistY = (mapY + 1 - py) * deltaY;
      }
      let side = 0;
      let hit = false;
      let guard = 0;
      while (!hit && guard++ < 160) {
        if (sideDistX < sideDistY) {
          sideDistX += deltaX;
          mapX += stepX;
          side = 0;
        } else {
          sideDistY += deltaY;
          mapY += stepY;
          side = 1;
        }
        const prep = this.prepForCell(mapX, mapY);
        if (prep === this.voidPrep) {
          hit = true;
          side = -1;
          break;
        }
        const li = (mapY - prep.oy) * prep.size + (mapX - prep.ox);
        const ov = this.overrides.size ? this.overrides.get(ovKey(mapX, mapY)) : undefined;
        if ((ov ? ov.type : prep.cellType[li]) !== 0) hit = true;
      }
      if (!hit) {
        zbuf[x] = 1e9;
        continue;
      }
      if (side === -1) {
        // Out of the generated world: treat as a far wall lost in the haze.
        const perpV = MAX_DIST + 4;
        zbuf[x] = perpV;
        for (let y = 0; y < H; y++) {
          const p0 = (y * W + x) * 3;
          lin[p0] = HAZE_R;
          lin[p0 + 1] = HAZE_G;
          lin[p0 + 2] = HAZE_B;
        }
        continue;
      }
      let perp = side === 0 ? sideDistX - deltaX : sideDistY - deltaY;
      if (perp < 0.03) perp = 0.03;
      zbuf[x] = perp;
      if (perp > MAX_DIST) continue;

      // Room behind the wall supplies the wall material and ceiling height.
      const priorX = side === 0 ? mapX - stepX : mapX;
      const priorY = side === 1 ? mapY - stepY : mapY;
      const behind = this.prepForCell(priorX, priorY);
      let rid = -1;
      if (behind !== this.voidPrep) {
        const bli = (priorY - behind.oy) * behind.size + (priorX - behind.ox);
        const bov = this.overrides.size ? this.overrides.get(ovKey(priorX, priorY)) : undefined;
        if (bov) rid = bov.roomId;
        else if (bli >= 0 && bli < behind.roomId.length) rid = behind.roomId[bli];
      }
      const hostPrep = behind !== this.voidPrep ? behind : this.prepForCell(mapX, mapY);
      const famIdx = rid >= 0 ? Math.max(0, Math.min(4, hostPrep.fam[rid] ?? 0)) : 0;
      const ft = hostPrep.tex[famIdx] ?? hostPrep.tex[0];
      if (!ft) continue;
      const wt = ft.wall;
      const ceilH = rid >= 0 ? hostPrep.ceil[rid] || NOMINAL_CEIL : NOMINAL_CEIL;
      // Walls run floor to the room's true ceiling height (plus a hair to close the seam).
      const topH = ceilH + 0.03;
      const br = this.lightForRoom(rid, hostPrep);
      const hitX = px + perp * rayX;
      const hitY = py + perp * rayY;
      const wallCoord = side === 0 ? hitY : hitX;
      const wallFrac = wallCoord - Math.floor(wallCoord);
      // Geometry-aware corner flags along the wall face: open neighbours are convex bevels,
      // solid neighbours with an open diagonal are concave creases that collect AO.
      let openNeg = false;
      let openPos = false;
      let creaseNeg = false;
      let creasePos = false;
      if (side === 0) {
        openNeg = this.cellIsFloor(mapX, mapY - 1);
        openPos = this.cellIsFloor(mapX, mapY + 1);
        creaseNeg = !openNeg && this.cellIsFloor(priorX, mapY - 1);
        creasePos = !openPos && this.cellIsFloor(priorX, mapY + 1);
      } else {
        openNeg = this.cellIsFloor(mapX - 1, mapY);
        openPos = this.cellIsFloor(mapX + 1, mapY);
        creaseNeg = !openNeg && this.cellIsFloor(mapX - 1, priorY);
        creasePos = !openPos && this.cellIsFloor(mapX + 1, priorY);
      }
      const top = horizon - (f * (topH - EYE)) / perp;
      const bottom = horizon + (f * EYE) / perp;
      let y0 = Math.ceil(top);
      if (y0 < 0) y0 = 0;
      let y1 = Math.floor(bottom);
      if (y1 > H - 1) y1 = H - 1;
      if (y0 > y1) continue;

      // Face normal, wall tangent and texture LOD from the pixel footprint.
      const fnx = side === 0 ? -stepX : 0;
      const fny = side === 1 ? -stepY : 0;
      const tX = side === 0 ? 0 : 1;
      const tY = side === 0 ? 1 : 0;
      const invTile = 1 / wt.tile;
      const fuW = wallCoord * invTile;
      const fz = perp / f;
      const along = side === 0 ? Math.abs(rayY) : Math.abs(rayX);
      const fh = (perp * stepH) / Math.max(0.12, along);
      const lgF = Math.log2(fz > fh ? fz : fh);
      let lod = lgF + wt.lodK;
      if (lod < 0.35) lod = 0.35;
      let lvl = lod | 0;
      if (lvl > wt.maxLevel) lvl = wt.maxLevel;
      const lv = wt.levels[lvl];
      const trans = fogTrans(perp);
      const haz = 1 - trans;
      const ai = rid >= 0 && rid < hostPrep.ambR.length ? rid : 0;
      const ambR = AMB_BASE * br * hostPrep.ambR[ai];
      const ambG = AMB_BASE * br * hostPrep.ambG[ai];
      const ambB = AMB_BASE * br * hostPrep.ambB[ai];
      const spec = wt.spec;
      const skirt = wt.skirt;
      const wList = lightList(hostPrep, rid);
      const zStep = perp / f;
      // Wall wear (scuffs, damp, mold) sampled bilinearly at the wall face so marks fade smoothly
      // along the wall instead of stepping at cell borders.
      const wallWear = hostPrep.wearWall ? sampleGrid(hostPrep.wearWall, hostPrep.size, hitX - hostPrep.ox, hitY - hostPrep.oy) : 0;
      let z = EYE + ((horizon - y0) * perp) / f;
      const vhx = -perp * rayX;
      const vhy = -perp * rayY;
      let idx3 = (y0 * W + x) * 3;
      for (let y = y0; y <= y1; y++, idx3 += W * 3, z -= zStep) {
        let fv = z * invTile;
        fv = 1 - (fv - Math.floor(fv));
        sampleLevel(lv, fuW, fv, S);
        let ar = S2L[(S[0] * 255) | 0];
        let ag = S2L[(S[1] * 255) | 0];
        let ab = S2L[(S[2] * 255) | 0];
        // Baseboard at the foot of the wall with a thin trim highlight on top.
        if (skirt > 0.01 && z < 0.14) {
          const sk = smoothstep(0.128, 0.108, z) * skirt;
          const trim = smoothstep(0.012, 0.0, Math.abs(z - 0.128)) * skirt;
          ar = ar * (1 - 0.72 * sk) + 0.012 * sk + 0.03 * trim;
          ag = ag * (1 - 0.72 * sk) + 0.011 * sk + 0.028 * trim;
          ab = ab * (1 - 0.7 * sk) + 0.01 * sk + 0.024 * trim;
        }
        // Contact ambient occlusion at the floor and ceiling junctions, plus base splash grime.
        let ao = 0.56 + 0.44 * smoothstep(0.0, 0.34, z);
        ao *= 0.68 + 0.32 * smoothstep(0.0, 0.28, topH - z);
        ao *= 1 - 0.1 * smoothstep(0.6, 0.05, z) * (0.35 + 0.65 * S[3]);
        // Wall wear decals: damp, mold and scuffs, broken up by the texture grain.
        if (wallWear > 0.01) {
          const wm = wallWear * (0.45 + 0.55 * smoothstep(0.1, 1.25, z)) * (0.55 + 0.65 * S[3]);
          const k = wm > 1 ? 1 : wm;
          ar *= 1 - 0.42 * k;
          ag *= 1 - 0.46 * k;
          ab *= 1 - 0.54 * k;
        }
        // Rounded convex corners tilt the normal toward the open side; inner creases collect AO.
        let tilt = 0;
        let edgeDark = 0;
        if (openNeg && wallFrac < BEVEL_W) {
          const t = 1 - wallFrac / BEVEL_W;
          tilt -= t * 0.9;
          edgeDark = t * 0.16;
        }
        if (openPos && 1 - wallFrac < BEVEL_W) {
          const t = 1 - (1 - wallFrac) / BEVEL_W;
          tilt += t * 0.9;
          if (t * 0.16 > edgeDark) edgeDark = t * 0.16;
        }
        if (creaseNeg && wallFrac < BEVEL_W * 2.6) {
          const c = 0.34 * smoothstep(BEVEL_W * 2.6, 0, wallFrac);
          if (c > edgeDark) edgeDark = c;
        }
        if (creasePos && 1 - wallFrac < BEVEL_W * 2.6) {
          const c = 0.34 * smoothstep(BEVEL_W * 2.6, 0, 1 - wallFrac);
          if (c > edgeDark) edgeDark = c;
        }
        ao *= 1 - edgeDark;
        ar *= ao;
        ag *= ao;
        ab *= ao;

        const tnx = S[4] * 0.85 + tilt;
        const tny = S[5] * 0.85;
        let nx = fnx + tX * tnx;
        let ny = fny + tY * tnx;
        let nz = tny;
        const nl = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
        nx *= nl;
        ny *= nl;
        nz *= nl;
        const vz = EYE - z;
        const vl = 1 / Math.sqrt(vhx * vhx + vhy * vhy + vz * vz);
        let gloss = (1 - S[3]) * spec * 1.4;
        if (gloss > 1) gloss = 1;
        shade(hitX, hitY, z, nx, ny, nz, vhx * vl, vhy * vl, vz * vl, gloss, spec, wList, L);
        const rim = 1 + L[9] * RIM_GAIN * (0.18 + 0.82 * gloss);
        lin[idx3] = (ar * (ambR * rim + L[0]) + L[3]) * trans + (HAZE_R + L[6]) * haz;
        lin[idx3 + 1] = (ag * (ambG * rim + L[1]) + L[4]) * trans + (HAZE_G + L[7]) * haz;
        lin[idx3 + 2] = (ab * (ambB * rim + L[2]) + L[5]) * trans + (HAZE_B + L[8]) * haz;
      }
    }

    /* ----- pass 2: ceilings (true per-room heights) and floors, respecting the wall zbuffer ----- */

    const overrides = this.overrides;
    const hasOv = overrides.size > 0;
    const curPrep = this.currentPrep;
    const bright = this.bright;
    const brightLen = bright.length;
    const pocketPrep = this.pocketPrep;
    const gridSx = this.gridSx;
    const gridSy = this.gridSy;
    const prepGrid = this.prepGrid;
    // Rows [0, ceilLimit) look up at ceilings; rows [ceilLimit, H) look down at floors.
    const ceilLimit = Math.min(H, Math.max(0, Math.ceil(horizon - 0.5)));

    /* ----- pass 2a: ceilings, cast per column so every room shows its own ceiling height ----- */

    for (let x = 0; x < W; x++) {
      const camX = (2 * (x + 0.5)) / W - 1;
      const rayX = dirX + planeX * camX;
      const rayY = dirY + planeY * camX;
      let mapX = Math.floor(px);
      let mapY = Math.floor(py);
      const deltaX = rayX === 0 ? 1e30 : Math.abs(1 / rayX);
      const deltaY = rayY === 0 ? 1e30 : Math.abs(1 / rayY);
      let stepX: number;
      let stepY: number;
      let sideDistX: number;
      let sideDistY: number;
      if (rayX < 0) {
        stepX = -1;
        sideDistX = (px - mapX) * deltaX;
      } else {
        stepX = 1;
        sideDistX = (mapX + 1 - px) * deltaX;
      }
      if (rayY < 0) {
        stepY = -1;
        sideDistY = (py - mapY) * deltaY;
      } else {
        stepY = 1;
        sideDistY = (mapY + 1 - py) * deltaY;
      }
      const zWall = zbuf[x];
      let tEnter = 0;
      let entrySide = -1;
      let curY = 0;
      let pCeil = -1;
      let pPrep: Prepared | null = null;
      let pRid = -1;
      let guard = 0;
      // Cast the cell the ray is in before stepping, so every cell is drawn over its own span
      // [tEnter, tExit] and the last floor cell reaches the wall face (no haze gap at the seam).
      while (curY < ceilLimit && guard++ < 160) {
        const stepXAxis = sideDistX < sideDistY;
        const tExit = stepXAxis ? sideDistX : sideDistY;
        const side = stepXAxis ? 0 : 1;
        // A ray that starts exactly on a cell border takes one zero-length first step; allow it.
        if (tEnter >= zWall) break;
        if (tExit < tEnter - 1e-9 || (tExit <= tEnter && tEnter > 1e-6)) break;
        const tEnd = tExit < zWall ? tExit : zWall;
        let prep: Prepared | null = null;
        if (pocketPrep) {
          if (mapX >= 0 && mapY >= 0 && mapX < pocketPrep.size && mapY < pocketPrep.size) prep = pocketPrep;
        } else {
          const ix = (mapX >> 7) - gridSx + 1;
          const iy = (mapY >> 7) - gridSy + 1;
          if (ix >= 0 && ix <= 2 && iy >= 0 && iy <= 2) prep = prepGrid[iy * 3 + ix];
        }
        if (!prep) break; // ungenerated neighbour: the wall pass already left haze here
        const li = (mapY - prep.oy) * prep.size + (mapX - prep.ox);
        const ov = hasOv ? overrides.get(ovKey(mapX, mapY)) : undefined;
        if ((ov ? ov.type : prep.cellType[li]) !== 0) break; // wall cell: covered by the wall pass
        const rid = ov ? ov.roomId : prep.roomId[li];
        const ceilH = rid >= 0 ? prep.ceil[rid] || NOMINAL_CEIL : NOMINAL_CEIL;
        const hmE = ceilH - EYE;

        // Visible riser where the ceiling steps down from a taller room into a lower one.
        if (pPrep && pCeil > ceilH + 0.04 && tEnter > 0.02 && hmE > 0.05) {
          const yB = horizon - (f * hmE) / tEnter;
          const r1 = Math.min(ceilLimit - 1, Math.ceil(yB) - 1);
          if (r1 >= curY) {
            const pFamIdx = pRid >= 0 && pRid < pPrep.fam.length ? pPrep.fam[pRid] : 0;
            const pFt = pPrep.tex[pFamIdx] ?? pPrep.tex[0];
            const pWall = pFt ? pFt.wall : null;
            const bWallX = px + tEnter * rayX;
            const bWallY = py + tEnter * rayY;
            const bCoord = entrySide === 0 ? bWallY : bWallX;
            const bnx = entrySide === 0 ? -stepX : 0;
            const bny = entrySide === 1 ? -stepY : 0;
            const pBr = this.lightForRoom(pRid, pPrep);
            const pai = pRid >= 0 && pRid < pPrep.ambR.length ? pRid : 0;
            const bAmbR = AMB_BASE * pBr * pPrep.ambR[pai];
            const bAmbG = AMB_BASE * pBr * pPrep.ambG[pai];
            const bAmbB = AMB_BASE * pBr * pPrep.ambB[pai];
            const bFog = fogTrans(tEnter);
            const bHaz = 1 - bFog;
            const bSpec = pWall ? pWall.spec : 0.1;
            const bInvTile = pWall ? 1 / pWall.tile : 1;
            const bFoot = Math.max(tEnter * stepH, (tEnter * tEnter) / (f * Math.max(0.4, (pCeil - EYE) * 0.5)));
            const bLod = Math.max(0.35, Math.log2(bFoot) + (pWall ? pWall.lodK : 0));
            const bLvl = pWall ? Math.min(pWall.maxLevel, bLod | 0) : 0;
            const zStepB = tEnter / f;
            const bList = lightList(pPrep, pRid);
            let zB = EYE + ((horizon - (curY + 0.5)) * tEnter) / f;
            for (let y = curY; y <= r1; y++, zB -= zStepB) {
              let ar: number;
              let ag: number;
              let ab: number;
              let roughB = 0.85;
              if (pWall) {
                let fv = zB * bInvTile;
                fv = 1 - (fv - Math.floor(fv));
                sampleLevel(pWall.levels[bLvl], bCoord * bInvTile, fv, S);
                ar = S2L[(S[0] * 255) | 0];
                ag = S2L[(S[1] * 255) | 0];
                ab = S2L[(S[2] * 255) | 0];
                roughB = S[3];
              } else {
                ar = 0.3;
                ag = 0.29;
                ab = 0.26;
              }
              const aoB = (0.62 + 0.38 * smoothstep(0, 0.3, zB)) * (0.7 + 0.3 * smoothstep(0, 0.26, pCeil - zB));
              ar *= aoB;
              ag *= aoB;
              ab *= aoB;
              const vzB = EYE - zB;
              const vlB = 1 / Math.sqrt(tEnter * tEnter * (rayX * rayX + rayY * rayY) + vzB * vzB);
              let glossB = (1 - roughB) * bSpec * 1.4;
              if (glossB > 1) glossB = 1;
              shade(bWallX, bWallY, zB, bnx, bny, 0, -tEnter * rayX * vlB, -tEnter * rayY * vlB, vzB * vlB, glossB, bSpec, bList, L);
              const rimB = 1 + L[9] * RIM_GAIN * (0.18 + 0.82 * glossB);
              const o3 = (y * W + x) * 3;
              lin[o3] = (ar * (bAmbR * rimB + L[0]) + L[3]) * bFog + (HAZE_R + L[6]) * bHaz;
              lin[o3 + 1] = (ag * (bAmbG * rimB + L[1]) + L[4]) * bFog + (HAZE_G + L[7]) * bHaz;
              lin[o3 + 2] = (ab * (bAmbB * rimB + L[2]) + L[5]) * bFog + (HAZE_B + L[8]) * bHaz;
            }
            curY = r1 + 1;
          }
        }

        const tN = tEnter < 0.02 ? 0.02 : tEnter;
        const tF = tEnd < 0.02 ? 0.02 : tEnd;
        const yNear = horizon - (f * hmE) / tN;
        const yFar = horizon - (f * hmE) / tF;
        let y0 = Math.ceil(yNear);
        if (y0 < curY) y0 = curY;
        let y1 = Math.floor(yFar);
        if (y1 > ceilLimit - 1) y1 = ceilLimit - 1;
        if (y1 >= y0 && hmE > 0.05) {
          const famIdx = rid >= 0 && rid < prep.fam.length ? prep.fam[rid] : 0;
          const ft = prep.tex[famIdx] ?? prep.tex[0];
          if (ft) {
            const texC = ft.ceil;
            const br = this.lightForRoom(rid, prep);
            const ai = rid >= 0 && rid < prep.ambR.length ? rid : 0;
            const ambR = AMB_BASE * br * prep.ambR[ai];
            const ambG = AMB_BASE * br * prep.ambG[ai];
            const ambB = AMB_BASE * br * prep.ambB[ai];
            const cFi = !ov ? prep.fixIdx[li] : 0;
            const cFix = cFi > 0 ? prep.fixtures[cFi - 1].x : 0;
            const cFiy = cFi > 0 ? prep.fixtures[cFi - 1].y : 0;
            let wallBits = 0;
            if (!ov) {
              const lx = mapX - prep.ox;
              const ly = mapY - prep.oy;
              const psz = prep.size;
              const ctA = prep.cellType;
              if (lx > 0 && ctA[ly * psz + lx - 1] !== 0) wallBits |= 1;
              if (lx < psz - 1 && ctA[ly * psz + lx + 1] !== 0) wallBits |= 2;
              if (ly > 0 && ctA[(ly - 1) * psz + lx] !== 0) wallBits |= 4;
              if (ly < psz - 1 && ctA[(ly + 1) * psz + lx] !== 0) wallBits |= 8;
            }
            const wearCeil = prep.wearCeil;
            const invTileC = 1 / texC.tile;
            const ceilSpec = texC.spec;
            const cList = lightList(prep, rid);
            for (let y = y0; y <= y1; y++) {
              const dyC = horizon - (y + 0.5);
              if (dyC <= 0.02) continue;
              const t = (f * hmE) / dyC;
              if (t > MAX_DIST) continue;
              const wx = px + t * rayX;
              const wy = py + t * rayY;
              const idx3 = (y * W + x) * 3;
              const trans = fogTrans(t);
              const haz = 1 - trans;

              // Recessed troffer: dark metal frame and an inset prismatic diffuser.
              if (cFi > 0) {
                const fxp = wx - prep.ox - cFix;
                const fyp = wy - prep.oy - cFiy;
                const ax = Math.abs(fxp - 0.5);
                const ay = Math.abs(fyp - 1.0);
                if (ax < 0.36 && ay < 0.66) {
                  const k = cFi - 1;
                  const lit = prep.fixLit[k];
                  if (ax < 0.30 && ay < 0.60) {
                    const uu = (fxp - 0.2) / 0.6;
                    const vv = (fyp - 0.4) / 1.2;
                    const efD = Math.min(0.30 - ax, 0.60 - ay);
                    const edgeFade = smoothstep(0, 0.07, efD);
                    const centre = Math.hypot((uu - 0.5) * 2, (vv - 0.5) * 2);
                    const hot = 1 - smoothstep(0, 1.0, centre);
                    const pu = uu * 6;
                    const pv = vv * 12;
                    const fu2 = pu - Math.floor(pu);
                    const fv2 = pv - Math.floor(pv);
                    const prismAmt = 1 - smoothstep(3, 12, t);
                    const prism = Math.min(Math.min(fu2, 1 - fu2) * 6, Math.min(fv2, 1 - fv2) * 12) < 0.1 ? 1 - 0.1 * prismAmt : 1;
                    const profile = (0.78 + 0.22 * edgeFade) * (0.9 + 0.16 * hot) * prism;
                    if (lit > 0.03) {
                      const em = 2.2 * lit * profile;
                      const er = prep.fixR[k] * em;
                      const eg = prep.fixG[k] * em;
                      const eb = prep.fixB[k] * em;
                      const tR = 0.45 + 0.55 * trans;
                      lin[idx3] = er * tR + HAZE_R * haz * 0.85;
                      lin[idx3 + 1] = eg * tR + HAZE_G * haz * 0.85;
                      lin[idx3 + 2] = eb * tR + HAZE_B * haz * 0.85;
                      const bi = ((y >> 2) * bloomW + (x >> 2)) * 3;
                      bloomA[bi] += er * 0.0075;
                      bloomA[bi + 1] += eg * 0.0075;
                      bloomA[bi + 2] += eb * 0.0075;
                    } else {
                      // Dead diffuser: pale acrylic under room light.
                      shade(wx, wy, ceilH, 0, 0, -1, 0, 0, -1, 0, 0, cList, L);
                      const pv2 = profile;
                      lin[idx3] = (0.46 * (ambR + L[0]) * pv2) * trans + HAZE_R * haz;
                      lin[idx3 + 1] = (0.46 * (ambG + L[1]) * pv2) * trans + HAZE_G * haz;
                      lin[idx3 + 2] = (0.44 * (ambB + L[2]) * pv2) * trans + HAZE_B * haz;
                    }
                  } else {
                    // Metal frame lip: darker toward the ceiling tile, a hair of specular on the bevel.
                    const lip = smoothstep(0.30, 0.36, ax) + smoothstep(0.60, 0.66, ay);
                    const fk = 1 - 0.5 * (lip > 1 ? 1 : lip);
                    shade(wx, wy, ceilH, 0, 0, -1, 0, 0, -1, 0.25, 0.4, cList, L);
                    lin[idx3] = (0.11 * fk * (ambR + L[0]) + L[3] * 0.6) * trans + HAZE_R * haz;
                    lin[idx3 + 1] = (0.11 * fk * (ambG + L[1]) + L[4] * 0.6) * trans + HAZE_G * haz;
                    lin[idx3 + 2] = (0.105 * fk * (ambB + L[2]) + L[5] * 0.6) * trans + HAZE_B * haz;
                  }
                  continue;
                }
              }

              let foot = t * stepH;
              const footD = (t * t) / (f * hmE);
              if (footD > foot) foot = footD;
              let lod = Math.log2(foot < 1e-4 ? 1e-4 : foot) + texC.lodK;
              if (lod < 0.35) lod = 0.35;
              let lvl = lod | 0;
              if (lvl > texC.maxLevel) lvl = texC.maxLevel;
              sampleLevel(texC.levels[lvl], wx * invTileC, wy * invTileC, S);
              let ar = S2L[(S[0] * 255) | 0];
              let ag = S2L[(S[1] * 255) | 0];
              let ab = S2L[(S[2] * 255) | 0];
              // Ceiling wear: yellow-brown water stains and mold.
              if (wearCeil) {
                const wv = sampleGrid(wearCeil, prep.size, wx - prep.ox, wy - prep.oy);
                if (wv > 0.01) {
                  const wk = wv * (0.6 + 0.6 * S[3]);
                  const k = wk > 1 ? 1 : wk;
                  ar *= 1 - 0.46 * k;
                  ag *= 1 - 0.5 * k;
                  ab *= 1 - 0.58 * k;
                }
              }
              // Wall-adjacency contact AO on the ceiling.
              if (wallBits) {
                const fxC = wx - mapX;
                const fyC = wy - mapY;
                let aoC = 1;
                if (wallBits & 1) aoC *= 0.6 + 0.4 * smoothstep(0.0, 0.42, fxC);
                if (wallBits & 2) aoC *= 0.6 + 0.4 * smoothstep(0.0, 0.42, 1 - fxC);
                if (wallBits & 4) aoC *= 0.6 + 0.4 * smoothstep(0.0, 0.42, fyC);
                if (wallBits & 8) aoC *= 0.6 + 0.4 * smoothstep(0.0, 0.42, 1 - fyC);
                ar *= aoC;
                ag *= aoC;
                ab *= aoC;
              }
              let nxC = S[4] * 0.8;
              let nyC = S[5] * 0.8;
              const nlC = 1 / Math.sqrt(nxC * nxC + nyC * nyC + 1);
              nxC *= nlC;
              nyC *= nlC;
              const nzC = -nlC;
              let glossC = (1 - S[3]) * ceilSpec * 1.4;
              if (glossC > 1) glossC = 1;
              if (glossC > 0.05) {
                const vxC = px - wx;
                const vyC = py - wy;
                const vzC = EYE - ceilH;
                const vlC = 1 / Math.sqrt(vxC * vxC + vyC * vyC + vzC * vzC);
                shade(wx, wy, ceilH, nxC, nyC, nzC, vxC * vlC, vyC * vlC, vzC * vlC, glossC, ceilSpec, cList, L);
              } else {
                shade(wx, wy, ceilH, nxC, nyC, nzC, 0, 0, -1, 0, 0, cList, L);
              }
              const rimC = 1 + L[9] * RIM_GAIN * (0.18 + 0.82 * glossC);
              lin[idx3] = (ar * (ambR * rimC + L[0]) + L[3]) * trans + (HAZE_R + L[6]) * haz;
              lin[idx3 + 1] = (ag * (ambG * rimC + L[1]) + L[4]) * trans + (HAZE_G + L[7]) * haz;
              lin[idx3 + 2] = (ab * (ambB * rimC + L[2]) + L[5]) * trans + (HAZE_B + L[8]) * haz;
            }
          }
          curY = y1 + 1;
        }
        pCeil = ceilH;
        pPrep = prep;
        pRid = rid;
        if (tExit >= zWall) break;
        if (side === 0) {
          mapX += stepX;
          sideDistX += deltaX;
        } else {
          mapY += stepY;
          sideDistY += deltaY;
        }
        entrySide = side;
        tEnter = tExit;
      }
    }

    /* ----- pass 2b: floors (row cast, wear decals, contact shadow, planar reflection) ----- */

    for (let y = ceilLimit; y < H; y++) {
      const dyRow = y + 0.5 - horizon;
      if (dyRow <= 0.3) continue;
      const rowDist = (f * EYE) / dyRow;
      if (rowDist > MAX_DIST) continue;
      const camX0 = -1 + 1 / W;
      const ray0X = dirX + planeX * camX0;
      const ray0Y = dirY + planeY * camX0;
      const stepWx = (rowDist * 2 * planeX) / W;
      const stepWy = (rowDist * 2 * planeY) / W;
      let wx = px + rowDist * ray0X;
      let wy = py + rowDist * ray0Y;
      const trans = fogTrans(rowDist);
      const haz = 1 - trans;
      const footH = rowDist * stepH;
      const footD = (rowDist * rowDist) / (f * EYE);
      const footprint = footH > footD ? footH : footD;
      const lgF = Math.log2(footprint < 1e-4 ? 1e-4 : footprint);
      const rowBase = y * W;
      // Per-cell cache: consecutive pixels usually stay in the same metre cell.
      let lastGx = 0x7fffffff;
      let lastGy = 0x7fffffff;
      let cSkip = true;
      let cPrep: Prepared | null = null;
      let cRid = -1;
      let cFt: FamTextures | null = null;
      let cAmbR = 0;
      let cAmbG = 0;
      let cAmbB = 0;
      let cList: number[] | undefined;
      let cWall = 0; // bit 1 W, 2 E, 4 N, 8 S: solid neighbour cells (floor contact AO)
      for (let x = 0; x < W; x++, wx += stepWx, wy += stepWy) {
        if (rowDist >= zbuf[x]) continue;
        const gx = Math.floor(wx);
        const gy = Math.floor(wy);
        if (gx !== lastGx || gy !== lastGy) {
          lastGx = gx;
          lastGy = gy;
          cSkip = true;
          cWall = 0;
          let prep: Prepared | null = null;
          if (pocketPrep) {
            if (gx >= 0 && gy >= 0 && gx < pocketPrep.size && gy < pocketPrep.size) prep = pocketPrep;
          } else {
            const ix = (gx >> 7) - gridSx + 1;
            const iy = (gy >> 7) - gridSy + 1;
            if (ix >= 0 && ix <= 2 && iy >= 0 && iy <= 2) prep = prepGrid[iy * 3 + ix];
          }
          if (prep) {
            const li = (gy - prep.oy) * prep.size + (gx - prep.ox);
            const ov = hasOv ? overrides.get(ovKey(gx, gy)) : undefined;
            if (ov ? ov.type === 0 : prep.cellType[li] === 0) {
              const rid0 = ov ? ov.roomId : prep.roomId[li];
              const famIdx = rid0 >= 0 && rid0 < prep.fam.length ? prep.fam[rid0] : 0;
              const ft0 = prep.tex[famIdx] ?? prep.tex[0];
              if (ft0) {
                cSkip = false;
                cPrep = prep;
                cRid = rid0;
                cFt = ft0;
                const br0 = prep === curPrep ? (rid0 >= 0 && rid0 < brightLen ? bright[rid0] : 0.82) : 0.95;
                const ai0 = rid0 >= 0 && rid0 < prep.ambR.length ? rid0 : 0;
                cAmbR = AMB_BASE * br0 * prep.ambR[ai0];
                cAmbG = AMB_BASE * br0 * prep.ambG[ai0];
                cAmbB = AMB_BASE * br0 * prep.ambB[ai0];
                cList = lightList(prep, rid0);
                if (!ov) {
                  const lx = gx - prep.ox;
                  const ly = gy - prep.oy;
                  const psz = prep.size;
                  const ct = prep.cellType;
                  if (lx > 0 && ct[ly * psz + lx - 1] !== 0) cWall |= 1;
                  if (lx < psz - 1 && ct[ly * psz + lx + 1] !== 0) cWall |= 2;
                  if (ly > 0 && ct[(ly - 1) * psz + lx] !== 0) cWall |= 4;
                  if (ly < psz - 1 && ct[(ly + 1) * psz + lx] !== 0) cWall |= 8;
                }
              }
            }
          }
        }
        if (cSkip || !cPrep || !cFt) continue;
        const prep = cPrep;
        const rid = cRid;
        const ambR = cAmbR;
        const ambG = cAmbG;
        const ambB = cAmbB;
        const tex = cFt.floor;
        const idx3 = (rowBase + x) * 3;

        let ao = 1;
        if (cWall) {
          const fx = wx - gx;
          const fy = wy - gy;
          if (cWall & 1) ao *= 0.56 + 0.44 * smoothstep(0.0, 0.42, fx);
          if (cWall & 2) ao *= 0.56 + 0.44 * smoothstep(0.0, 0.42, 1 - fx);
          if (cWall & 4) ao *= 0.56 + 0.44 * smoothstep(0.0, 0.42, fy);
          if (cWall & 8) ao *= 0.56 + 0.44 * smoothstep(0.0, 0.42, 1 - fy);
        }
        const invTile = 1 / tex.tile;
        let lod = lgF + tex.lodK;
        if (lod < 0.35) lod = 0.35;
        let lvl = lod | 0;
        if (lvl > tex.maxLevel) lvl = tex.maxLevel;
        sampleLevel(tex.levels[lvl], wx * invTile, wy * invTile, S);
        let ar = S2L[(S[0] * 255) | 0] * ao;
        let ag = S2L[(S[1] * 255) | 0] * ao;
        let ab = S2L[(S[2] * 255) | 0] * ao;

        // Wear decals, wetness and contact / soft directional prop shadows.
        const lxw = wx - prep.ox;
        const lyw = wy - prep.oy;
        let wet = 0;
        if (prep.wearFloor) {
          const dirt = sampleGrid(prep.wearFloor, prep.size, lxw, lyw);
          if (dirt > 0.01) {
            let dm = dirt * (0.62 + 0.55 * S[3]);
            if (dm > 1) dm = 1;
            ar *= 1 - 0.36 * dm;
            ag *= 1 - 0.38 * dm;
            ab *= 1 - 0.44 * dm;
          }
        }
        if (prep.wearWet) wet = sampleGrid(prep.wearWet, prep.size, lxw, lyw);
        let sh = 0;
        if (prep.shadow) {
          sh = sampleGrid(prep.shadow, prep.size * 2, lxw * 2, lyw * 2);
          if (sh > 0.01) {
            const k = 1 - 0.85 * sh;
            ar *= k;
            ag *= k;
            ab *= k;
          }
        }
        if (wet > 0.01) {
          ar *= 1 - 0.1 * wet;
          ag *= 1 - 0.07 * wet;
          ab *= 1 - 0.035 * wet;
        }

        // Tangent-space normal map → world normal, wet film sharpens it.
        let nx = S[4] * 0.8;
        let ny = S[5] * 0.8;
        const nl = 1 / Math.sqrt(nx * nx + ny * ny + 1);
        nx *= nl;
        ny *= nl;
        const nz = nl;
        const rough = S[3] * (1 - 0.78 * wet);
        let gloss = (1 - rough) * tex.spec * 1.4;
        if (gloss > 1) gloss = 1;
        const vx = px - wx;
        const vy = py - wy;
        if (gloss > 0.05) {
          const vl = 1 / Math.sqrt(vx * vx + vy * vy + EYE * EYE);
          shade(wx, wy, 0, nx, ny, nz, vx * vl, vy * vl, EYE * vl, gloss, tex.spec, cList, L);
        } else {
          shade(wx, wy, 0, nx, ny, nz, 0, 0, 1, 0, 0, cList, L);
        }

        // Planar reflection on glossy / wet floors: sample the mirrored scene above the horizon.
        let reflW = 0;
        let rr = 0;
        let rg = 0;
        let rb = 0;
        const fres = L[9];
        if (gloss > 0.16 && fres > 0.015) {
          const yR = 2 * horizon - (y + 0.5);
          if (yR > 0.5 && yR < H - 1.5) {
            const bw = 0.6 + S[3] * 6;
            let sy0 = yR - bw;
            let sy1 = yR + bw;
            let syc = yR;
            if (sy0 < 0) sy0 = 0;
            else if (sy0 > H - 1.001) sy0 = H - 1.001;
            if (sy1 < 0) sy1 = 0;
            else if (sy1 > H - 1.001) sy1 = H - 1.001;
            if (syc < 0) syc = 0;
            else if (syc > H - 1.001) syc = H - 1.001;
            const r0 = ((syc | 0) * W + x) * 3;
            const r1 = ((sy0 | 0) * W + x) * 3;
            const r2 = ((sy1 | 0) * W + x) * 3;
            rr = lin[r0] * 0.5 + (lin[r1] + lin[r2]) * 0.25;
            rg = lin[r0 + 1] * 0.5 + (lin[r1 + 1] + lin[r2 + 1]) * 0.25;
            rb = lin[r0 + 2] * 0.5 + (lin[r1 + 2] + lin[r2 + 2]) * 0.25;
            reflW = REFL_GAIN * fres * gloss;
            if (reflW > 0.55) reflW = 0.55;
          }
        }

        const rim = 1 + fres * RIM_GAIN * (0.18 + 0.82 * gloss);
        const spk = 1 - 0.75 * sh;
        let dr = ar * (ambR * rim + L[0]) + L[3] * spk;
        let dg = ag * (ambG * rim + L[1]) + L[4] * spk;
        let db = ab * (ambB * rim + L[2]) + L[5] * spk;
        if (reflW > 0.001) {
          const inv = 1 - reflW;
          dr = dr * inv + rr * reflW;
          dg = dg * inv + rg * reflW;
          db = db * inv + rb * reflW;
        }
        lin[idx3] = dr * trans + (HAZE_R + L[6]) * haz;
        lin[idx3 + 1] = dg * trans + (HAZE_G + L[7]) * haz;
        lin[idx3 + 2] = db * trans + (HAZE_B + L[8]) * haz;
      }
    }

    /* ----- pass 3: textured sprites (props, signs, actors) ----- */

    const invDet = 1 / (planeX * dirY - dirX * planeY);
    const drawList: Array<{ s: Sprite; tx: number; ty: number }> = [];
    for (const s of sprites) {
      const relX = s.x - px;
      const relY = s.y - py;
      const ty = invDet * (-planeY * relX + planeX * relY);
      if (ty <= 0.18 || ty > MAX_DIST) continue;
      const tx = invDet * (dirY * relX - dirX * relY);
      drawList.push({ s, tx, ty });
    }
    drawList.sort((a, b) => b.ty - a.ty);

    for (const { s, tx, ty } of drawList) {
      const screenX = (W / 2) * (1 + tx / ty);
      const ppm = f / ty;
      const halfPx = Math.max(1.4, s.halfW * ppm);
      const yTop = horizon - (f * (s.zTop - EYE)) / ty;
      const yBot = horizon - (f * (s.zBase - EYE)) / ty;
      const left = screenX - halfPx;
      const right = screenX + halfPx;
      const wPx = right - left;
      const hPx = yBot - yTop;
      if (hPx <= 0.3 || wPx <= 0.3) continue;
      const x0 = Math.max(0, Math.floor(left));
      const x1 = Math.min(W - 1, Math.ceil(right));
      const y0 = Math.max(0, Math.floor(yTop));
      const y1 = Math.min(H - 1, Math.ceil(yBot));
      if (x0 > x1 || y0 > y1) continue;
      const trans = fogTrans(ty);
      const haz = 1 - trans;

      // Sprite lighting: emissive sprites ignore scene light; the rest use room ambient plus
      // the fixtures of their own room on a camera-facing billboard normal.
      let lr: number;
      let lg: number;
      let lb: number;
      const dxc = px - s.x;
      const dyc = py - s.y;
      const dl = Math.hypot(dxc, dyc) || 1;
      const nx = dxc / dl;
      const ny = dyc / dl;
      const zc = (s.zBase + s.zTop) * 0.5;
      if (s.em > 0) {
        lr = s.tint[0] * s.em;
        lg = s.tint[1] * s.em;
        lb = s.tint[2] * s.em;
      } else {
        lr = AMB_BASE * s.light * AMB_R * s.tint[0];
        lg = AMB_BASE * s.light * AMB_G * s.tint[1];
        lb = AMB_BASE * s.light * AMB_B * s.tint[2];
        const sss = s.sss;
        for (let i = 0; i < nL; i++) {
          if (s.prep && (lPrep[i] !== s.prep || lRid[i] !== s.rid)) continue;
          const ddx = lX[i] - s.x;
          const ddy = lY[i] - s.y;
          const ddz = lZ[i] - zc;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 > LIGHT_CUT) continue;
          const inv = 1 / Math.sqrt(d2);
          const ndl = (ddx * nx + ddy * ny + ddz * 0.75) * inv;
          if (ndl > 0) {
            const att = (lI[i] / (1 + d2 * LIGHT_K)) * (ndl > 1 ? 1 : ndl) * s.light;
            lr += lCr[i] * att * s.tint[0];
            lg += lCg[i] * att * s.tint[1];
            lb += lCb[i] * att * s.tint[2];
          }
          if (sss) {
            // Subsurface scattering: light on the far side of the billboard glows through
            // thin translucent materials (leaves, pale plastic, the cooler bottle).
            const back = -(ddx * inv * nx + ddy * inv * ny);
            if (back > 0.05) {
              const att = (lI[i] / (1 + d2 * LIGHT_K)) * s.light * back * 0.85;
              lr += lCr[i] * att * s.tint[0] * sss[0];
              lg += lCg[i] * att * s.tint[1] * sss[1];
              lb += lCb[i] * att * s.tint[2] * sss[2];
            }
          }
        }
      }

      const tex = s.tex;
      const tw = tex.w;
      const th = tex.h;
      const invW = tw / wPx;
      const invH = th / hPx;
      const pointSample = wPx < tw * 0.6;
      const TR = tex.r;
      const TG = tex.g;
      const TB = tex.b;
      const TA = tex.a;
      const spriteTrans = s.em > 0 ? 0.4 + 0.6 * trans : trans;
      const spriteHaze = 1 - spriteTrans;
      for (let y = y0; y <= y1; y++) {
        const v = (y + 0.5 - yTop) * invH - 0.5;
        for (let x = x0; x <= x1; x++) {
          if (ty >= zbuf[x]) continue;
          const u = (x + 0.5 - left) * invW - 0.5;
          let sr: number;
          let sg: number;
          let sb: number;
          let sa: number;
          if (pointSample) {
            const ix = Math.max(0, Math.min(tw - 1, Math.round(u)));
            const iy = Math.max(0, Math.min(th - 1, Math.round(v)));
            const ti = iy * tw + ix;
            sa = TA[ti] * (1 / 255);
            if (sa < 0.08) continue;
            sr = TR[ti];
            sg = TG[ti];
            sb = TB[ti];
          } else {
            const cx = Math.max(0, Math.min(tw - 1.001, u));
            const cy = Math.max(0, Math.min(th - 1.001, v));
            const ix = cx | 0;
            const iy = cy | 0;
            const fx = cx - ix;
            const fy = cy - iy;
            const i00 = iy * tw + ix;
            const i10 = i00 + 1;
            const i01 = i00 + tw;
            const i11 = i01 + 1;
            const w00 = (1 - fx) * (1 - fy);
            const w10 = fx * (1 - fy);
            const w01 = (1 - fx) * fy;
            const w11 = fx * fy;
            sa = (TA[i00] * w00 + TA[i10] * w10 + TA[i01] * w01 + TA[i11] * w11) * (1 / 255);
            if (sa < 0.035) continue;
            sr = TR[i00] * w00 + TR[i10] * w10 + TR[i01] * w01 + TR[i11] * w11;
            sg = TG[i00] * w00 + TG[i10] * w10 + TG[i01] * w01 + TG[i11] * w11;
            sb = TB[i00] * w00 + TB[i10] * w10 + TB[i01] * w01 + TB[i11] * w11;
          }
          const p = (y * W + x) * 3;
          const cr = S2L[(sr * 0.999) | 0] * lr * spriteTrans + HAZE_R * spriteHaze;
          const cg = S2L[(sg * 0.999) | 0] * lg * spriteTrans + HAZE_G * spriteHaze;
          const cb = S2L[(sb * 0.999) | 0] * lb * spriteTrans + HAZE_B * spriteHaze;
          const inv = 1 - sa;
          lin[p] = lin[p] * inv + cr * sa;
          lin[p + 1] = lin[p + 1] * inv + cg * sa;
          lin[p + 2] = lin[p + 2] * inv + cb * sa;
        }
      }

      // Soft bloom halo around emissive sprites (exit signs, screens, anachronisms).
      if (s.em > 0 && s.bloom > 0) {
        const bcx = screenX * 0.25;
        const bcy = ((yTop + yBot) * 0.5) * 0.25;
        const rad = Math.max(1.5, halfPx * 0.25 * 1.8);
        const r0 = Math.ceil(rad * 2.2);
        const hr = s.tint[0] * s.em * s.bloom * 0.16;
        const hg = s.tint[1] * s.em * s.bloom * 0.16;
        const hb = s.tint[2] * s.em * s.bloom * 0.16;
        const bx0 = Math.max(0, Math.floor(bcx - r0));
        const bx1 = Math.min(bloomW - 1, Math.ceil(bcx + r0));
        const by0 = Math.max(0, Math.floor(bcy - r0));
        const by1 = Math.min(bloomH - 1, Math.ceil(bcy + r0));
        for (let by = by0; by <= by1; by++) {
          for (let bx = bx0; bx <= bx1; bx++) {
            const ddx = (bx + 0.5 - bcx) / rad;
            const ddy = (by + 0.5 - bcy) / rad;
            const g = Math.exp(-(ddx * ddx + ddy * ddy) * 1.7);
            const bi = (by * bloomW + bx) * 3;
            bloomA[bi] += hr * g;
            bloomA[bi + 1] += hg * g;
            bloomA[bi + 2] += hb * g;
          }
        }
      }
    }

    /* ----- bloom blur (quarter resolution, separable) ----- */

    for (let y = 0; y < bloomH; y++) {
      for (let x = 0; x < bloomW; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let wsum = 0;
        for (let k = -3; k <= 3; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= bloomW) continue;
          const ak = k < 0 ? -k : k;
          const w = 5 - ak;
          const bi = (y * bloomW + xx) * 3;
          r += bloomA[bi] * w;
          g += bloomA[bi + 1] * w;
          b += bloomA[bi + 2] * w;
          wsum += w;
        }
        const bi = (y * bloomW + x) * 3;
        bloomB[bi] = r / wsum;
        bloomB[bi + 1] = g / wsum;
        bloomB[bi + 2] = b / wsum;
      }
    }
    for (let y = 0; y < bloomH; y++) {
      for (let x = 0; x < bloomW; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let wsum = 0;
        for (let k = -3; k <= 3; k++) {
          const yy = y + k;
          if (yy < 0 || yy >= bloomH) continue;
          const ak = k < 0 ? -k : k;
          const w = 5 - ak;
          const bi = (yy * bloomW + x) * 3;
          r += bloomB[bi] * w;
          g += bloomB[bi + 1] * w;
          b += bloomB[bi + 2] * w;
          wsum += w;
        }
        const bi = (y * bloomW + x) * 3;
        bloomA[bi] = r / wsum;
        bloomA[bi + 1] = g / wsum;
        bloomA[bi + 2] = b / wsum;
      }
    }

    /* ----- pass 4: bloom composite, ACES filmic tone map, vignette, grain ----- */

    const outBuf = this.aaBuf;
    const luma = this.lumaBuf;
    this.frameNo = (this.frameNo + 1) & 1023;
    const grainSeed = this.frameNo * 17 + 3;
    const invW2 = 1 / (W * 0.5);
    const invH2 = 1 / (H * 0.5);
    const maxBx = bloomW - 1.001;
    const maxBy = bloomH - 1.001;
    for (let y = 0; y < H; y++) {
      const nyy = (y + 0.5 - H * 0.5) * invH2;
      const byf = Math.min(maxBy, Math.max(0, y * 0.25 - 0.375));
      const by = byf | 0;
      const fyB = byf - by;
      const rowB0 = by * bloomW;
      const rowB1 = by + 1 < bloomH ? (by + 1) * bloomW : rowB0;
      for (let x = 0; x < W; x++) {
        const nxx = (x + 0.5 - W * 0.5) * invW2;
        const r2 = nxx * nxx + nyy * nyy;
        const vig = 1 - 0.2 * Math.min(1, r2 * 0.6);
        const bxf = Math.min(maxBx, Math.max(0, x * 0.25 - 0.375));
        const bx = bxf | 0;
        const fxB = bxf - bx;
        const b00 = (rowB0 + bx) * 3;
        const b10 = b00 + 3;
        const b01 = (rowB1 + bx) * 3;
        const b11 = b01 + 3;
        const w00 = (1 - fxB) * (1 - fyB);
        const w10 = fxB * (1 - fyB);
        const w01 = (1 - fxB) * fyB;
        const w11 = fxB * fyB;
        const p = (y * W + x) * 3;
        let cr = lin[p] * EXPOSURE + (bloomA[b00] * w00 + bloomA[b10] * w10 + bloomA[b01] * w01 + bloomA[b11] * w11) * BLOOM_STRENGTH;
        let cg = lin[p + 1] * EXPOSURE + (bloomA[b00 + 1] * w00 + bloomA[b10 + 1] * w10 + bloomA[b01 + 1] * w01 + bloomA[b11 + 1] * w11) * BLOOM_STRENGTH;
        let cb = lin[p + 2] * EXPOSURE + (bloomA[b00 + 2] * w00 + bloomA[b10 + 2] * w10 + bloomA[b01 + 2] * w01 + bloomA[b11 + 2] * w11) * BLOOM_STRENGTH;
        cr *= vig;
        cg *= vig;
        cb *= vig;
        // ACES filmic curve (Narkowicz fit): filmic highlight roll-off, no clipping.
        cr = (cr * (2.51 * cr + 0.03)) / (cr * (2.43 * cr + 0.59) + 0.14);
        cg = (cg * (2.51 * cg + 0.03)) / (cg * (2.43 * cg + 0.59) + 0.14);
        cb = (cb * (2.51 * cb + 0.03)) / (cb * (2.43 * cb + 0.59) + 0.14);
        if (cr > 1) cr = 1;
        else if (cr < 0) cr = 0;
        if (cg > 1) cg = 1;
        else if (cg < 0) cg = 0;
        if (cb > 1) cb = 1;
        else if (cb < 0) cb = 0;
        const gr = (ihash(x + grainSeed * 13, y + 7) - 0.5) * 7;
        let r = L2S[(cr * (L2S_N - 1)) | 0] * 255 + gr;
        let g = L2S[(cg * (L2S_N - 1)) | 0] * 255 + gr;
        let b = L2S[(cb * (L2S_N - 1)) | 0] * 255 + gr;
        if (r < 0) r = 0;
        else if (r > 255) r = 255;
        if (g < 0) g = 0;
        else if (g > 255) g = 255;
        if (b < 0) b = 0;
        else if (b > 255) b = 255;
        const ri = r | 0;
        const gi = g | 0;
        const bi = b | 0;
        outBuf[y * W + x] = 0xff000000 | (bi << 16) | (gi << 8) | ri;
        luma[y * W + x] = (ri * 0.299 + gi * 0.587 + bi * 0.114) * (1 / 255);
      }
    }

    /* ----- anti-aliasing: edge-directed blend along detected luma edges (mipmaps first) ----- */

    for (let x = 0; x < W; x++) {
      buf[x] = outBuf[x];
      buf[(H - 1) * W + x] = outBuf[(H - 1) * W + x];
    }
    for (let y = 1; y < H - 1; y++) {
      const row = y * W;
      buf[row] = outBuf[row];
      buf[row + W - 1] = outBuf[row + W - 1];
      for (let x = 1; x < W - 1; x++) {
        const i = row + x;
        const c = outBuf[i];
        const lC = luma[i];
        const lN = luma[i - W];
        const lS = luma[i + W];
        const lW = luma[i - 1];
        const lE = luma[i + 1];
        let mn = lC;
        let mx = lC;
        if (lN < mn) mn = lN;
        if (lN > mx) mx = lN;
        if (lS < mn) mn = lS;
        if (lS > mx) mx = lS;
        if (lW < mn) mn = lW;
        if (lW > mx) mx = lW;
        if (lE < mn) mn = lE;
        if (lE > mx) mx = lE;
        const con = mx - mn;
        if (con < 0.06) {
          buf[i] = c;
          continue;
        }
        // Edge tangent = perpendicular to the luma gradient; blend along it to soften stairs.
        const gx = lW - lE;
        const gy = lN - lS;
        const gl = Math.sqrt(gx * gx + gy * gy);
        if (gl < 1e-4) {
          buf[i] = c;
          continue;
        }
        const ux = -gy / gl;
        const uy = gx / gl;
        samplePacked(outBuf, W, H, x + ux * 1.35, y + uy * 1.35, AA_T);
        const t1r = AA_T[0];
        const t1g = AA_T[1];
        const t1b = AA_T[2];
        samplePacked(outBuf, W, H, x - ux * 1.35, y - uy * 1.35, AA_T);
        const amt = 0.46 * smoothstep(0.06, 0.24, con);
        const r = (c & 255) * (1 - amt) + (t1r + AA_T[0]) * 0.5 * amt;
        const g = ((c >>> 8) & 255) * (1 - amt) + (t1g + AA_T[1]) * 0.5 * amt;
        const b = ((c >>> 16) & 255) * (1 - amt) + (t1b + AA_T[2]) * 0.5 * amt;
        const ri = r > 255 ? 255 : r < 0 ? 0 : r | 0;
        const gi = g > 255 ? 255 : g < 0 ? 0 : g | 0;
        const bi = b > 255 ? 255 : b < 0 ? 0 : b | 0;
        buf[i] = 0xff000000 | (bi << 16) | (gi << 8) | ri;
      }
    }

    ctx.putImageData(img, 0, 0);

    // Hum voices (world space) and audio update.
    this.audio.update(voices, { x: px, y: py, angle: this.angle });
  }
}
