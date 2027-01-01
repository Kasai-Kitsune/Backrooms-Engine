// WebGL2 deferred renderer for the geometry Walk view. No dependencies beyond gl.ts helpers.
//
// Frame: shadow maps -> G-buffer (architecture / props / troffer lenses) -> SSAO -> planar
// reflection (mirrored camera, half res) -> fullscreen PBR lighting -> bloom -> ACES composite
// -> FXAA. All shading is linear HDR; the G-buffer packs oct-encoded normals, roughness, metal,
// emissive and bounce-light tint; surfaces use Poly Haven / generated PBR sets.

import {
  aabbInFrustum,
  createProgram,
  frustumPlanes,
  mat4,
  mat4Invert,
  mat4LookAt,
  mat4Multiply,
  mat4Perspective,
  uniforms,
  type Mat4,
  type Vec3,
} from './gl';
import { buildPreparedGeometry, TROFFER_LENS } from './geometry';
import { library, type MaterialDef } from './materials';
import { ARCH_STRIDE, PROP_STRIDE, PropBuilder, type ArchBatchData, type PropBatchData } from './mesh';
import type { Prepared } from './prep';
import { getArtCanvas } from './propArt';
import { MAP_SHEAR, type MapLodData } from './mapLod';
import { buildActorGeometry } from './props3d';
import * as SH from './rendererShaders';

export interface RenderLight {
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
  intensity: number;
  radius: number;
}

export interface RenderActor {
  x: number;
  z: number;
  yaw: number;
}

export interface RenderCamera {
  x: number;
  eyeY: number;
  z: number;
  yaw: number;
  pitch: number;
  fovY: number;
}

export interface RenderFrame {
  cam: RenderCamera;
  preps: Prepared[];
  lights: RenderLight[];
  actors: RenderActor[];
  time: number;
}

export interface MapRenderCamera {
  cx: number;
  cy: number;
  /** View size in CSS pixels. */
  w: number;
  h: number;
  /** Map zoom in CSS pixels per metre. */
  ppm: number;
}

/** GPU copy of one map LOD mesh and its baked light map; owned by the caller through this handle. */
export interface MapLodHandle {
  ox: number;
  oy: number;
  size: number;
  batches: BatchGPU[];
  light: WebGLTexture;
}

export interface MapRenderFrame {
  cam: MapRenderCamera;
  lods: MapLodHandle[];
}

type Bounds = [number, number, number, number, number, number];

interface BatchGPU {
  matId: number;
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  count: number;
  bounds: Bounds;
}

interface TileGPU {
  bounds: Bounds;
  arch: BatchGPU[];
  props: BatchGPU[];
}

interface PrepGPU {
  version: number;
  tiles: TileGPU[];
}

interface SetTex {
  albedo: WebGLTexture;
  normal: WebGLTexture;
  orm: WebGLTexture;
}

interface Target {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

interface GBufTarget {
  fbo: WebGLFramebuffer;
  colors: WebGLTexture[];
  depth: WebGLTexture;
  w: number;
  h: number;
}

interface Prog {
  p: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

const MAX_LIGHTS = 24;
const LENS_CAP = 640;
const SHADOW_SIZE = 1024;
const AMB_SCALE = 1.0;
const HAZE: Vec3 = [0.29, 0.245, 0.15];
const HAZE_LIN = 0.019;
const HAZE_QUAD = 0.0011;
const SCAT_GAIN = 2.4;
const EXPOSURE = 0.86;
const BLOOM_STRENGTH = 0.5;
const BLOOM_THRESHOLD = 1.25;
const SSAO_RADIUS = 0.75;

export class WalkRenderer {
  private gl: WebGL2RenderingContext;
  private anisoExt: EXT_texture_filter_anisotropic | null;
  private maxAniso = 1;

  private W = 0;
  private H = 0;
  private w2 = 0;
  private h2 = 0;
  private w4 = 0;
  private h4 = 0;

  private pArch!: Prog;
  private pProp!: Prog;
  private pLens!: Prog;
  private pDepthArch!: Prog;
  private pDepthProp!: Prog;
  private pSSAO!: Prog;
  private pSSAOBlur!: Prog;
  private pLight!: Prog;
  private pBright!: Prog;
  private pBlur!: Prog;
  private pComposite!: Prog;
  private pFXAA!: Prog;
  private pMap!: Prog;

  private mapVP = mat4();

  private emptyVAO!: WebGLVertexArrayObject;
  private lensVAO!: WebGLVertexArrayObject;
  private lensVBO!: WebGLBuffer;
  private lensData = new Float32Array(LENS_CAP * 4 * 8);
  private lensCount = 0;

  private gb: GBufTarget | null = null;
  private reflGB: GBufTarget | null = null;
  private reflHDR: Target | null = null;
  private ssaoA: Target | null = null;
  private ssaoB: Target | null = null;
  private hdr: Target | null = null;
  private bloomA: Target | null = null;
  private bloomB: Target | null = null;
  private ldr: Target | null = null;

  private shadowFBO: WebGLFramebuffer[] = [];
  private shadowTex: WebGLTexture[] = [];
  private shadowVP: Mat4[] = [mat4(), mat4()];
  private shadowActive: [boolean, boolean] = [false, false];

  private sets = new Map<string, SetTex>();
  private artTex = new Map<string, WebGLTexture>();
  private wearTex = new WeakMap<Prepared, WebGLTexture>();
  private zeroWearTex!: WebGLTexture;
  private whiteTex!: WebGLTexture;
  private flatNormalTex!: WebGLTexture;
  private flatORMTex!: WebGLTexture;

  private prepGPU = new WeakMap<Prepared, PrepGPU>();

  // Per-frame scratch.
  private proj = mat4();
  private view = mat4();
  private viewProj = mat4();
  private invViewProj = mat4();
  private invProj = mat4();
  private viewProjR = mat4();
  private invViewProjR = mat4();
  private reflProj = mat4();
  private reflView = mat4();
  private shadowProj = mat4();
  private shadowView = mat4();
  private planes = new Float32Array(24);
  private reflPlanes = new Float32Array(24);
  private viewRot = new Float32Array(9);
  private lPos = new Float32Array(MAX_LIGHTS * 4);
  private lCol = new Float32Array(MAX_LIGHTS * 4);
  private lPosM = new Float32Array(MAX_LIGHTS * 4);
  private lightCount = 0;
  private camPos: Vec3 = [0, 0, 0];

  static async create(canvas: HTMLCanvasElement): Promise<WalkRenderer> {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not available');
    await library.whenReady();
    const r = new WalkRenderer(gl);
    return r;
  }

  private constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic');
    if (this.anisoExt) this.maxAniso = Math.min(8, gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number);
    const floatExt = gl.getExtension('EXT_color_buffer_half_float') ?? gl.getExtension('EXT_color_buffer_float');
    if (!floatExt) console.warn('renderer: float color buffers unavailable; HDR targets may not render');

    const prog = (vs: string, fs: string, label: string, names: string[]): Prog => {
      const p = createProgram(gl, vs, fs, label);
      return { p, u: uniforms(gl, p, names) };
    };

    this.pArch = prog(SH.GBUF_ARCH_VS, SH.GBUF_ARCH_FS, 'gbufArch', [
      'uViewProj', 'uMirrorY', 'uAlbedo', 'uNormalT', 'uORMT', 'uWear', 'uTile', 'uTint', 'uRoughMul',
      'uRoughAdd', 'uNormalStr', 'uWet', 'uWearMode', 'uUseWear', 'uPrepSize', 'uPrepOff', 'uTime',
    ]);
    this.pProp = prog(SH.GBUF_PROP_VS, SH.GBUF_PROP_FS, 'gbufProp', [
      'uViewProj', 'uMirrorY', 'uAlbedo', 'uNormalT', 'uORMT', 'uArt', 'uTile', 'uTint', 'uRoughBase',
      'uNormalStr', 'uMetal', 'uEmissive', 'uUseArt',
    ]);
    this.pLens = prog(SH.LENS_VS, SH.LENS_FS, 'lens', ['uViewProj', 'uMirrorY']);
    this.pDepthArch = prog(SH.GBUF_ARCH_VS, SH.EMPTY_FS, 'depthArch', ['uViewProj']);
    this.pDepthProp = prog(SH.GBUF_PROP_VS, SH.EMPTY_FS, 'depthProp', ['uViewProj']);
    this.pSSAO = prog(SH.FS_VS, SH.SSAO_FS, 'ssao', ['uDepth', 'uNrm', 'uProj', 'uInvProj', 'uViewRot', 'uRadius', 'uAoRes']);
    this.pSSAOBlur = prog(SH.FS_VS, SH.SSAO_BLUR_FS, 'ssaoBlur', ['uSrc', 'uDepth', 'uTexel']);
    this.pLight = prog(SH.FS_VS, SH.LIGHT_FS, 'light', [
      'uAlbAO', 'uNrmRough', 'uEmis', 'uBounce', 'uDepth', 'uSSAO', 'uRefl', 'uShadow0', 'uShadow1',
      'uInvViewProj', 'uViewProjR', 'uShadowVP0', 'uShadowVP1', 'uCamPos', 'uLPos[0]', 'uLCol[0]', 'uLCount',
      'uShadowIdx0', 'uShadowIdx1', 'uUseSSAO', 'uUseRefl', 'uAmbScale', 'uHaze', 'uHazeLin', 'uHazeQuad', 'uScatGain', 'uTime',
    ]);
    this.pBright = prog(SH.FS_VS, SH.BRIGHT_FS, 'bright', ['uSrc', 'uThreshold']);
    this.pBlur = prog(SH.FS_VS, SH.BLUR_FS, 'blur', ['uSrc', 'uDir']);
    this.pComposite = prog(SH.FS_VS, SH.COMPOSITE_FS, 'composite', ['uHDR', 'uBloom', 'uBloomStrength', 'uExposure', 'uTime']);
    this.pFXAA = prog(SH.FS_VS, SH.FXAA_FS, 'fxaa', ['uSrc', 'uTexel']);
    this.pMap = prog(SH.MAP_VS, SH.MAP_FS, 'map', ['uViewProj', 'uAlbedo', 'uLight', 'uTile', 'uTint', 'uPrepSize', 'uPrepOff']);

    // Sampler units (fixed per program).
    gl.useProgram(this.pArch.p);
    gl.uniform1i(this.pArch.u.uAlbedo, 0);
    gl.uniform1i(this.pArch.u.uNormalT, 1);
    gl.uniform1i(this.pArch.u.uORMT, 2);
    gl.uniform1i(this.pArch.u.uWear, 4);
    gl.useProgram(this.pProp.p);
    gl.uniform1i(this.pProp.u.uAlbedo, 0);
    gl.uniform1i(this.pProp.u.uNormalT, 1);
    gl.uniform1i(this.pProp.u.uORMT, 2);
    gl.uniform1i(this.pProp.u.uArt, 3);
    gl.useProgram(this.pSSAO.p);
    gl.uniform1i(this.pSSAO.u.uDepth, 0);
    gl.uniform1i(this.pSSAO.u.uNrm, 1);
    gl.useProgram(this.pSSAOBlur.p);
    gl.uniform1i(this.pSSAOBlur.u.uSrc, 0);
    gl.uniform1i(this.pSSAOBlur.u.uDepth, 1);
    gl.useProgram(this.pLight.p);
    gl.uniform1i(this.pLight.u.uAlbAO, 0);
    gl.uniform1i(this.pLight.u.uNrmRough, 1);
    gl.uniform1i(this.pLight.u.uEmis, 2);
    gl.uniform1i(this.pLight.u.uBounce, 3);
    gl.uniform1i(this.pLight.u.uDepth, 4);
    gl.uniform1i(this.pLight.u.uSSAO, 5);
    gl.uniform1i(this.pLight.u.uRefl, 6);
    gl.uniform1i(this.pLight.u.uShadow0, 7);
    gl.uniform1i(this.pLight.u.uShadow1, 8);
    gl.useProgram(this.pBright.p);
    gl.uniform1i(this.pBright.u.uSrc, 0);
    gl.useProgram(this.pBlur.p);
    gl.uniform1i(this.pBlur.u.uSrc, 0);
    gl.useProgram(this.pComposite.p);
    gl.uniform1i(this.pComposite.u.uHDR, 0);
    gl.uniform1i(this.pComposite.u.uBloom, 1);
    gl.useProgram(this.pFXAA.p);
    gl.uniform1i(this.pFXAA.u.uSrc, 0);
    gl.useProgram(this.pMap.p);
    gl.uniform1i(this.pMap.u.uAlbedo, 0);
    gl.uniform1i(this.pMap.u.uLight, 1);
    gl.useProgram(null);

    // Fullscreen triangle VAO.
    this.emptyVAO = gl.createVertexArray()!;

    // Dynamic lens quads.
    this.lensVAO = gl.createVertexArray()!;
    this.lensVBO = gl.createBuffer()!;
    gl.bindVertexArray(this.lensVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lensVBO);
    gl.bufferData(gl.ARRAY_BUFFER, this.lensData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 32, 20);
    const idx = new Uint16Array(LENS_CAP * 6);
    for (let i = 0; i < LENS_CAP; i++) {
      const b = i * 4;
      idx.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6);
    }
    const lensIBO = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lensIBO);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    // Fallback + helper textures.
    this.whiteTex = this.solidTex([255, 255, 255, 255], false);
    this.flatNormalTex = this.solidTex([128, 128, 255, 255], false);
    this.flatORMTex = this.solidTex([255, 178, 0, 255], false);
    this.zeroWearTex = this.solidTex([0, 0, 0, 255], true);

    // Shadow maps.
    for (let i = 0; i < 2; i++) {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fbo = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      this.shadowFBO.push(fbo);
      this.shadowTex.push(tex);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Upload the texture sets that finished loading.
    for (const [key, set] of library.sets) {
      this.sets.set(key, {
        albedo: this.imageTex(set.images.albedo, true),
        normal: this.imageTex(set.images.normal, false),
        orm: this.imageTex(set.images.orm, false),
      });
    }
  }

  /* ---------------- low-level texture helpers ---------------- */

  private solidTex(rgba: number[], repeat: boolean): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const w = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, w);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, w);
    return t;
  }

  private imageTex(img: HTMLImageElement, srgb: boolean): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (srgb) gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    if (this.anisoExt) gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
    return t;
  }

  private artTexture(key: string): WebGLTexture | null {
    const hit = this.artTex.get(key);
    if (hit) return hit;
    const canvas = getArtCanvas(key);
    if (!canvas || !canvas.width) return null;
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.anisoExt) gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, this.maxAniso));
    this.artTex.set(key, t);
    return t;
  }

  private wearTexture(prep: Prepared): WebGLTexture | null {
    if (!prep.wearFloor && !prep.wearWet && !prep.wearWall && !prep.wearCeil) return null;
    const hit = this.wearTex.get(prep);
    if (hit) return hit;
    const gl = this.gl;
    const N = prep.size;
    const data = new Uint8Array(N * N * 4);
    const pack = (g: Float32Array | null, o: number): void => {
      if (!g) return;
      const n = Math.min(N * N, g.length);
      for (let i = 0; i < n; i++) {
        const v = g[i];
        data[i * 4 + o] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255) | 0;
      }
    };
    pack(prep.wearFloor, 0);
    pack(prep.wearWet, 1);
    pack(prep.wearWall, 2);
    pack(prep.wearCeil, 3);
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.wearTex.set(prep, t);
    return t;
  }

  /* ---------------- render targets ---------------- */

  private colorTex(w: number, h: number, internal: number, format: number, type: number, filter: number, mips = false): WebGLTexture {
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  private fboFor(colors: WebGLTexture[], depth: WebGLTexture | null): WebGLFramebuffer {
    const gl = this.gl;
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    colors.forEach((c, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, c, 0));
    if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
    gl.drawBuffers(colors.length ? colors.map((_, i) => gl.COLOR_ATTACHMENT0 + i) : [gl.NONE]);
    if (!colors.length) gl.readBuffer(gl.NONE);
    return fbo;
  }

  private makeGBuf(w: number, h: number): GBufTarget {
    const gl = this.gl;
    const colors: WebGLTexture[] = [];
    for (let i = 0; i < 4; i++) colors.push(this.colorTex(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR));
    const depth = this.colorTex(w, h, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = this.fboFor(colors, depth);
    return { fbo, colors, depth, w, h };
  }

  private makeTarget(w: number, h: number, internal: number, format: number, type: number, mips = false): Target {
    const gl = this.gl;
    const tex = this.colorTex(w, h, internal, format, type, gl.LINEAR, mips);
    const fbo = this.fboFor([tex], null);
    return { fbo, tex, w, h };
  }

  private freeGBuf(g: GBufTarget | null): void {
    if (!g) return;
    const gl = this.gl;
    gl.deleteFramebuffer(g.fbo);
    for (const c of g.colors) gl.deleteTexture(c);
    gl.deleteTexture(g.depth);
  }

  private freeTarget(t: Target | null): void {
    if (!t) return;
    this.gl.deleteFramebuffer(t.fbo);
    this.gl.deleteTexture(t.tex);
  }

  resize(w: number, h: number): void {
    w = Math.max(2, Math.floor(w));
    h = Math.max(2, Math.floor(h));
    if (w === this.W && h === this.H) return;
    this.W = w;
    this.H = h;
    this.w2 = Math.max(2, w >> 1);
    this.h2 = Math.max(2, h >> 1);
    this.w4 = Math.max(2, w >> 2);
    this.h4 = Math.max(2, h >> 2);
    const gl = this.gl;
    this.freeGBuf(this.gb);
    this.freeGBuf(this.reflGB);
    this.freeTarget(this.reflHDR);
    this.freeTarget(this.ssaoA);
    this.freeTarget(this.ssaoB);
    this.freeTarget(this.hdr);
    this.freeTarget(this.bloomA);
    this.freeTarget(this.bloomB);
    this.freeTarget(this.ldr);
    this.gb = this.makeGBuf(w, h);
    this.reflGB = this.makeGBuf(this.w2, this.h2);
    this.reflHDR = this.makeTarget(this.w2, this.h2, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, true);
    this.ssaoA = this.makeTarget(this.w2, this.h2, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.ssaoB = this.makeTarget(this.w2, this.h2, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.hdr = this.makeTarget(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT);
    this.bloomA = this.makeTarget(this.w4, this.h4, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT);
    this.bloomB = this.makeTarget(this.w4, this.h4, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT);
    this.ldr = this.makeTarget(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /* ---------------- per-prep GPU geometry ---------------- */

  private makeBatch(data: ArchBatchData | PropBatchData, prop: boolean): BatchGPU {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const vbo = gl.createBuffer()!;
    const ibo = gl.createBuffer()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data.vertices, gl.STATIC_DRAW);
    const stride = prop ? PROP_STRIDE : ARCH_STRIDE;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.BYTE, true, stride, 12);
    if (prop) {
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 16);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, stride, 24);
    } else {
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, stride, 16);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { matId: data.matId, vao, vbo, ibo, count: data.indices.length, bounds: data.bounds as Bounds };
  }

  private unionBounds(a: Bounds, b: Bounds): void {
    if (b[0] < a[0]) a[0] = b[0];
    if (b[1] < a[1]) a[1] = b[1];
    if (b[2] < a[2]) a[2] = b[2];
    if (b[3] > a[3]) a[3] = b[3];
    if (b[4] > a[4]) a[4] = b[4];
    if (b[5] > a[5]) a[5] = b[5];
  }

  private ensurePrep(prep: Prepared): PrepGPU {
    const hit = this.prepGPU.get(prep);
    if (hit && hit.version === prep.geoVersion) return hit;
    if (hit) this.freePrepGPU(hit);
    const raw = buildPreparedGeometry(prep);
    const tiles: TileGPU[] = [];
    for (const t of raw) {
      const arch = t.arch.map((b) => this.makeBatch(b, false));
      const props = t.props.map((b) => this.makeBatch(b, true));
      if (!arch.length && !props.length) continue;
      const bounds: Bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (const b of arch) this.unionBounds(bounds, b.bounds);
      for (const b of props) this.unionBounds(bounds, b.bounds);
      tiles.push({ bounds, arch, props });
    }
    const g: PrepGPU = { version: prep.geoVersion, tiles };
    this.prepGPU.set(prep, g);
    return g;
  }

  private freePrepGPU(g: PrepGPU): void {
    const gl = this.gl;
    for (const t of g.tiles) {
      for (const b of t.arch) {
        gl.deleteVertexArray(b.vao);
        gl.deleteBuffer(b.vbo);
        gl.deleteBuffer(b.ibo);
      }
      for (const b of t.props) {
        gl.deleteVertexArray(b.vao);
        gl.deleteBuffer(b.vbo);
        gl.deleteBuffer(b.ibo);
      }
    }
  }

  /** Free GPU geometry + wear map for a prepared plan that was evicted. */
  disposePrep(prep: Prepared): void {
    const g = this.prepGPU.get(prep);
    if (g) {
      this.freePrepGPU(g);
      this.prepGPU.delete(prep);
    }
    const w = this.wearTex.get(prep);
    if (w) {
      this.gl.deleteTexture(w);
      this.wearTex.delete(prep);
    }
  }

  /* ---------------- Inspector map preview LODs ---------------- */

  uploadMapLod(lod: MapLodData): MapLodHandle {
    const batches = lod.batches.map((b) => this.makeBatch(b, false));
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, lod.size, lod.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, lod.light);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // The GPU owns the mesh and light map now; release the CPU copies to keep memory low.
    lod.batches = [];
    lod.light = new Uint8Array(0);
    return { ox: lod.ox, oy: lod.oy, size: lod.size, batches, light: tex };
  }

  dropMapLod(handle: MapLodHandle): void {
    const gl = this.gl;
    for (const b of handle.batches) {
      gl.deleteVertexArray(b.vao);
      gl.deleteBuffer(b.vbo);
      gl.deleteBuffer(b.ibo);
    }
    gl.deleteTexture(handle.light);
  }

  /** Draw the Inspector's bird's-eye preview into the canvas (no HDR targets, no Walk passes). */
  renderMap(frame: MapRenderFrame): void {
    const gl = this.gl;
    const dw = gl.drawingBufferWidth;
    const dh = gl.drawingBufferHeight;
    if (dw < 2 || dh < 2) return;
    const cam = frame.cam;
    const vx = cam.w / (2 * cam.ppm);
    const vy = cam.h / (2 * cam.ppm);
    if (!(vx > 0) || !(vy > 0)) return;
    // Orthographic top-down view aligned with the 2D map. Wall height shifts projected positions
    // up and right (oblique cutaway), while floors stay at their exact map position.
    const m = this.mapVP;
    m.fill(0);
    m[0] = 1 / vx;
    m[4] = MAP_SHEAR / vx;
    m[5] = MAP_SHEAR / vy;
    m[6] = -0.5;
    m[9] = -1 / vy;
    m[12] = -cam.cx / vx;
    m[13] = cam.cy / vy;
    m[14] = 0.5;
    m[15] = 1;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, dw, dh);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.colorMask(true, true, true, true);
    gl.clearColor(7 / 255, 8 / 255, 10 / 255, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const mats = library.materials;
    const micro = this.sets.get('micro');
    gl.useProgram(this.pMap.p);
    const u = this.pMap.u;
    gl.uniformMatrix4fv(u.uViewProj, false, m);
    for (const g of frame.lods) {
      this.texUnit(1, g.light);
      gl.uniform1f(u.uPrepSize, g.size);
      gl.uniform2f(u.uPrepOff, g.ox, g.oy);
      for (const b of g.batches) {
        const mat = mats[b.matId];
        if (!mat) continue;
        const set = this.sets.get(mat.setKey) ?? micro;
        if (!set) continue;
        this.texUnit(0, set.albedo);
        gl.uniform1f(u.uTile, mat.tile);
        gl.uniform3f(u.uTint, mat.tint[0], mat.tint[1], mat.tint[2]);
        gl.bindVertexArray(b.vao);
        gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_INT, 0);
      }
    }
    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    this.freeGBuf(this.gb);
    this.freeGBuf(this.reflGB);
    this.freeTarget(this.reflHDR);
    this.freeTarget(this.ssaoA);
    this.freeTarget(this.ssaoB);
    this.freeTarget(this.hdr);
    this.freeTarget(this.bloomA);
    this.freeTarget(this.bloomB);
    this.freeTarget(this.ldr);
    this.gb = this.reflGB = null;
    this.reflHDR = this.ssaoA = this.ssaoB = this.hdr = this.bloomA = this.bloomB = this.ldr = null;
    for (const t of this.shadowTex) gl.deleteTexture(t);
    for (const f of this.shadowFBO) gl.deleteFramebuffer(f);
    for (const s of this.sets.values()) {
      gl.deleteTexture(s.albedo);
      gl.deleteTexture(s.normal);
      gl.deleteTexture(s.orm);
    }
    this.sets.clear();
    for (const t of this.artTex.values()) gl.deleteTexture(t);
    this.artTex.clear();
    gl.deleteVertexArray(this.emptyVAO);
    gl.deleteVertexArray(this.lensVAO);
    gl.deleteBuffer(this.lensVBO);
    for (const pr of [this.pArch, this.pProp, this.pLens, this.pDepthArch, this.pDepthProp, this.pSSAO, this.pSSAOBlur, this.pLight, this.pBright, this.pBlur, this.pComposite, this.pFXAA, this.pMap]) {
      gl.deleteProgram(pr.p);
    }
  }

  /* ---------------- pass helpers ---------------- */

  private visTiles(preps: Prepared[], planes: Float32Array): Array<{ o: Prepared; t: TileGPU }> {
    const out: Array<{ o: Prepared; t: TileGPU }> = [];
    for (const prep of preps) {
      const g = this.ensurePrep(prep);
      for (const tile of g.tiles) {
        const b = tile.bounds;
        if (aabbInFrustum(planes, b[0], b[1], b[2], b[3], b[4], b[5])) out.push({ o: prep, t: tile });
      }
    }
    return out;
  }

  private texUnit(unit: number, tex: WebGLTexture): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  private fillLenses(preps: Prepared[], eye: Vec3): void {
    const arr = this.lensData;
    const maxD2 = 48 * 48;
    const w = TROFFER_LENS.w * 0.5;
    const l = TROFFER_LENS.l * 0.5;
    let n = 0;
    for (const prep of preps) {
      if (n >= LENS_CAP) break;
      const fx = prep.fixtures;
      const ox = prep.ox;
      const oy = prep.oy;
      for (let i = 0; i < fx.length && n < LENS_CAP; i++) {
        const f = fx[i];
        const cx = ox + f.x + 0.5;
        const cz = oy + f.y + 1.0;
        const dx = cx - eye[0];
        const dz = cz - eye[2];
        if (dx * dx + dz * dz > maxD2) continue;
        const ceil = prep.ceil[f.roomId] || 2.8;
        const y = ceil - TROFFER_LENS.drop;
        const lit = prep.fixLit[i] ?? 1;
        const r = prep.fixR[i] * lit;
        const g = prep.fixG[i] * lit;
        const b = prep.fixB[i] * lit;
        const base = n * 32;
        // quad corners (x-w,z-l) uv(0,0) · (x+w,z-l) uv(1,0) · (x+w,z+l) uv(1,1) · (x-w,z+l) uv(0,1)
        const corners = [
          [cx - w, cz - l, 0, 0],
          [cx + w, cz - l, 1, 0],
          [cx + w, cz + l, 1, 1],
          [cx - w, cz + l, 0, 1],
        ];
        for (let k = 0; k < 4; k++) {
          const o = base + k * 8;
          arr[o] = corners[k][0];
          arr[o + 1] = y;
          arr[o + 2] = corners[k][1];
          arr[o + 3] = corners[k][2];
          arr[o + 4] = corners[k][3];
          arr[o + 5] = r;
          arr[o + 6] = g;
          arr[o + 7] = b;
        }
        n++;
      }
    }
    this.lensCount = n;
    if (n > 0) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lensVBO);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr, 0, n * 32);
    }
  }

  private actorSig = '';
  private actorBatches: BatchGPU[] = [];

  private ensureActors(actors: RenderActor[]): void {
    let sig = '';
    for (const a of actors) sig += `${a.x.toFixed(2)},${a.z.toFixed(2)},${a.yaw.toFixed(2)};`;
    if (sig === this.actorSig) return;
    this.actorSig = sig;
    const gl = this.gl;
    for (const b of this.actorBatches) {
      gl.deleteVertexArray(b.vao);
      gl.deleteBuffer(b.vbo);
      gl.deleteBuffer(b.ibo);
    }
    this.actorBatches = [];
    if (!actors.length) return;
    const pb = new PropBuilder();
    for (const a of actors) buildActorGeometry(pb, a.x, a.z, a.yaw);
    for (const data of pb.build()) this.actorBatches.push(this.makeBatch(data, true));
  }

  private renderShadow(preps: Prepared[], slot: number, light: RenderLight): void {
    const gl = this.gl;
    const lx = light.x;
    const ly = light.y;
    const lz = light.z;
    const radius = light.radius + 1;
    mat4Perspective(this.shadowProj, 1.8, 1, 0.08, 18);
    mat4LookAt(this.shadowView, [lx, ly, lz], [lx, ly - 1, lz], [0, 0, -1]);
    mat4Multiply(this.shadowVP[slot], this.shadowProj, this.shadowView);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFBO[slot]);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.colorMask(false, false, false, false);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    const near = (b: Bounds): boolean => {
      const mx = (b[0] + b[3]) * 0.5;
      const my = (b[1] + b[4]) * 0.5;
      const mz = (b[2] + b[5]) * 0.5;
      const rr = 0.5 * Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) + radius;
      const dx = mx - lx;
      const dy = my - ly;
      const dz = mz - lz;
      return dx * dx + dy * dy + dz * dz < rr * rr;
    };

    gl.useProgram(this.pDepthArch.p);
    gl.uniformMatrix4fv(this.pDepthArch.u.uViewProj, false, this.shadowVP[slot]);
    for (const prep of preps) {
      const g = this.ensurePrep(prep);
      for (const tile of g.tiles) {
        for (const b of tile.arch) {
          if (!near(b.bounds)) continue;
          gl.bindVertexArray(b.vao);
          gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_INT, 0);
        }
      }
    }
    gl.useProgram(this.pDepthProp.p);
    gl.uniformMatrix4fv(this.pDepthProp.u.uViewProj, false, this.shadowVP[slot]);
    for (const prep of preps) {
      const g = this.ensurePrep(prep);
      for (const tile of g.tiles) {
        for (const b of tile.props) {
          if (!near(b.bounds)) continue;
          gl.bindVertexArray(b.vao);
          gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_INT, 0);
        }
      }
    }
    gl.bindVertexArray(null);
  }

  private drawGBuffer(gb: GBufTarget, vp: Mat4, mirrorY: number, tiles: Array<{ o: Prepared; t: TileGPU }>, planes: Float32Array, time: number): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, gb.fbo);
    gl.viewport(0, 0, gb.w, gb.h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const mats = library.materials;
    const micro = this.sets.get('micro');

    // ---- architecture ----
    gl.useProgram(this.pArch.p);
    const au = this.pArch.u;
    gl.uniformMatrix4fv(au.uViewProj, false, vp);
    gl.uniform1f(au.uMirrorY, mirrorY);
    gl.uniform1f(au.uTime, time);
    this.texUnit(4, this.zeroWearTex);
    for (const { o: prep, t: tile } of tiles) {
      const wear = this.wearTexture(prep);
      if (wear) this.texUnit(4, wear);
      gl.uniform1i(au.uUseWear, wear ? 1 : 0);
      gl.uniform1f(au.uPrepSize, prep.size);
      gl.uniform2f(au.uPrepOff, prep.ox, prep.oy);
      for (const b of tile.arch) {
        const bb = b.bounds;
        if (!aabbInFrustum(planes, bb[0], bb[1], bb[2], bb[3], bb[4], bb[5])) continue;
        const m = mats[b.matId];
        if (!m) continue;
        const set = this.sets.get(m.setKey) ?? micro;
        if (set) {
          this.texUnit(0, set.albedo);
          this.texUnit(1, set.normal);
          this.texUnit(2, set.orm);
        }
        gl.uniform1f(au.uTile, m.tile);
        gl.uniform3f(au.uTint, m.tint[0], m.tint[1], m.tint[2]);
        gl.uniform1f(au.uRoughMul, m.roughMul);
        gl.uniform1f(au.uRoughAdd, m.roughAdd);
        gl.uniform1f(au.uNormalStr, m.normalStrength);
        gl.uniform1f(au.uWet, m.wet ? 1 : 0);
        gl.uniform1i(au.uWearMode, m.wear);
        gl.bindVertexArray(b.vao);
        gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_INT, 0);
      }
    }

    // ---- props, fixtures, actors ----
    gl.useProgram(this.pProp.p);
    const pu = this.pProp.u;
    gl.uniformMatrix4fv(pu.uViewProj, false, vp);
    gl.uniform1f(pu.uMirrorY, mirrorY);
    this.texUnit(3, this.whiteTex);
    const drawPropBatch = (b: BatchGPU): void => {
      const bb = b.bounds;
      if (!aabbInFrustum(planes, bb[0], bb[1], bb[2], bb[3], bb[4], bb[5])) return;
      const m = mats[b.matId];
      if (!m) return;
      const set = this.sets.get(m.setKey) ?? micro;
      if (set) {
        this.texUnit(0, set.albedo);
        this.texUnit(1, set.normal);
        this.texUnit(2, set.orm);
      }
      const art = m.art ? this.artTexture(m.art) : null;
      this.texUnit(3, art ?? this.whiteTex);
      gl.uniform1i(pu.uUseArt, art ? 1 : 0);
      gl.uniform1f(pu.uTile, m.tile);
      gl.uniform3f(pu.uTint, m.tint[0], m.tint[1], m.tint[2]);
      gl.uniform1f(pu.uRoughBase, m.roughBase);
      gl.uniform1f(pu.uNormalStr, m.normalStrength);
      gl.uniform1f(pu.uMetal, m.metal);
      gl.uniform1f(pu.uEmissive, m.emissive);
      gl.bindVertexArray(b.vao);
      gl.drawElements(gl.TRIANGLES, b.count, gl.UNSIGNED_INT, 0);
    };
    for (const { t: tile } of tiles) {
      for (const b of tile.props) drawPropBatch(b);
    }
    for (const b of this.actorBatches) drawPropBatch(b);

    // ---- troffer lenses ----
    if (this.lensCount > 0) {
      gl.useProgram(this.pLens.p);
      gl.uniformMatrix4fv(this.pLens.u.uViewProj, false, vp);
      gl.uniform1f(this.pLens.u.uMirrorY, mirrorY);
      gl.bindVertexArray(this.lensVAO);
      gl.drawElements(gl.TRIANGLES, this.lensCount * 6, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
  }

  private fsDraw(fbo: WebGLFramebuffer | null, w: number, h: number): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(this.emptyVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  private drawLighting(
    target: WebGLFramebuffer,
    w: number,
    h: number,
    gb: GBufTarget,
    camPos: Vec3,
    invVP: Mat4,
    useSSAO: number,
    useRefl: number,
    reflTex: WebGLTexture,
    sIdx0: number,
    sIdx1: number,
    mirrored: boolean,
    time: number,
  ): void {
    const gl = this.gl;
    gl.useProgram(this.pLight.p);
    const u = this.pLight.u;
    this.texUnit(0, gb.colors[0]);
    this.texUnit(1, gb.colors[1]);
    this.texUnit(2, gb.colors[2]);
    this.texUnit(3, gb.colors[3]);
    this.texUnit(4, gb.depth);
    this.texUnit(5, this.ssaoB!.tex);
    this.texUnit(6, reflTex);
    this.texUnit(7, this.shadowTex[0]);
    this.texUnit(8, this.shadowTex[1]);
    gl.uniformMatrix4fv(u.uInvViewProj, false, invVP);
    gl.uniformMatrix4fv(u.uViewProjR, false, this.viewProjR);
    gl.uniformMatrix4fv(u.uShadowVP0, false, this.shadowVP[0]);
    gl.uniformMatrix4fv(u.uShadowVP1, false, this.shadowVP[1]);
    gl.uniform3f(u.uCamPos, camPos[0], camPos[1], camPos[2]);
    gl.uniform4fv(u['uLPos[0]'], mirrored ? this.lPosM : this.lPos);
    gl.uniform4fv(u['uLCol[0]'], this.lCol);
    gl.uniform1i(u.uLCount, this.lightCount);
    gl.uniform1i(u.uShadowIdx0, sIdx0);
    gl.uniform1i(u.uShadowIdx1, sIdx1);
    gl.uniform1i(u.uUseSSAO, useSSAO);
    gl.uniform1i(u.uUseRefl, useRefl);
    gl.uniform1f(u.uAmbScale, AMB_SCALE);
    gl.uniform3f(u.uHaze, HAZE[0], HAZE[1], HAZE[2]);
    gl.uniform1f(u.uHazeLin, HAZE_LIN);
    gl.uniform1f(u.uHazeQuad, HAZE_QUAD);
    gl.uniform1f(u.uScatGain, SCAT_GAIN);
    gl.uniform1f(u.uTime, time);
    this.fsDraw(target, w, h);
  }

  /* ---------------- frame ---------------- */

  render(frame: RenderFrame): void {
    if (!this.gb || this.W < 2 || !this.hdr) return;
    const gl = this.gl;
    const cam = frame.cam;
    const W = this.W;
    const H = this.H;
    const eye: Vec3 = [cam.x, cam.eyeY, cam.z];
    this.camPos = eye;
    const timeS = frame.time % 100;
    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const cy = Math.cos(cam.yaw);
    const sy = Math.sin(cam.yaw);
    mat4Perspective(this.proj, cam.fovY, W / H, 0.05, 90);
    mat4LookAt(this.view, eye, [eye[0] + cy * cp, eye[1] + sp, eye[2] + sy * cp], [0, 1, 0]);
    mat4Multiply(this.viewProj, this.proj, this.view);
    mat4Invert(this.invViewProj, this.viewProj);
    mat4Invert(this.invProj, this.proj);
    const v = this.view;
    this.viewRot.set([v[0], v[1], v[2], v[4], v[5], v[6], v[8], v[9], v[10]]);
    // Mirror about the floor plane y = 0: viewProjR = viewProj * diag(1,-1,1,1).
    this.viewProjR.set(this.viewProj);
    for (let i = 4; i < 8; i++) this.viewProjR[i] = -this.viewProjR[i];
    mat4Invert(this.invViewProjR, this.viewProjR);

    // Lights.
    const nl = Math.min(MAX_LIGHTS, frame.lights.length);
    this.lightCount = nl;
    for (let i = 0; i < nl; i++) {
      const l = frame.lights[i];
      const o = i * 4;
      this.lPos[o] = l.x;
      this.lPos[o + 1] = l.y;
      this.lPos[o + 2] = l.z;
      this.lPos[o + 3] = l.radius;
      this.lPosM[o] = l.x;
      this.lPosM[o + 1] = -l.y;
      this.lPosM[o + 2] = l.z;
      this.lPosM[o + 3] = l.radius;
      this.lCol[o] = l.r;
      this.lCol[o + 1] = l.g;
      this.lCol[o + 2] = l.b;
      this.lCol[o + 3] = l.intensity;
    }

    const preps = frame.preps;
    this.ensureActors(frame.actors);
    this.fillLenses(preps, eye);
    frustumPlanes(this.planes, this.viewProj);
    frustumPlanes(this.reflPlanes, this.viewProjR);
    const tilesMain = this.visTiles(preps, this.planes);
    const tilesRefl = this.visTiles(preps, this.reflPlanes);

    // Key lights for shadow maps: the two strongest nearby live lamps.
    const cand: Array<{ i: number; score: number }> = [];
    for (let i = 0; i < nl; i++) {
      const l = frame.lights[i];
      if (l.intensity < 0.3) continue;
      const dx = l.x - eye[0];
      const dy = l.y - eye[1];
      const dz = l.z - eye[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > 42 * 42) continue;
      cand.push({ i, score: l.intensity / (1 + d2 * 0.05) });
    }
    cand.sort((a, b) => b.score - a.score);
    let sIdx0 = -1;
    let sIdx1 = -1;
    if (cand.length >= 1) {
      this.renderShadow(preps, 0, frame.lights[cand[0].i]);
      sIdx0 = cand[0].i;
    }
    if (cand.length >= 2) {
      this.renderShadow(preps, 1, frame.lights[cand[1].i]);
      sIdx1 = cand[1].i;
    }

    // Planar reflection: G-buffer + lighting + roughness mips (half res).
    this.drawGBuffer(this.reflGB!, this.viewProjR, -1, tilesRefl, this.reflPlanes, timeS);
    const camR: Vec3 = [eye[0], -eye[1], eye[2]];
    this.drawLighting(this.reflHDR!.fbo, this.w2, this.h2, this.reflGB!, camR, this.invViewProjR, 0, 0, this.whiteTex, -1, -1, true, timeS);
    this.texUnit(0, this.reflHDR!.tex);
    gl.generateMipmap(gl.TEXTURE_2D);

    // Main G-buffer.
    this.drawGBuffer(this.gb, this.viewProj, 1, tilesMain, this.planes, timeS);

    // SSAO at half res + depth-aware blur.
    gl.useProgram(this.pSSAO.p);
    const su = this.pSSAO.u;
    this.texUnit(0, this.gb.depth);
    this.texUnit(1, this.gb.colors[1]);
    gl.uniformMatrix4fv(su.uProj, false, this.proj);
    gl.uniformMatrix4fv(su.uInvProj, false, this.invProj);
    gl.uniformMatrix3fv(su.uViewRot, false, this.viewRot);
    gl.uniform1f(su.uRadius, SSAO_RADIUS);
    gl.uniform2f(su.uAoRes, this.w2, this.h2);
    this.fsDraw(this.ssaoA!.fbo, this.w2, this.h2);
    gl.useProgram(this.pSSAOBlur.p);
    const bu = this.pSSAOBlur.u;
    this.texUnit(0, this.ssaoA!.tex);
    this.texUnit(1, this.gb.depth);
    gl.uniform2f(bu.uTexel, 1 / this.w2, 1 / this.h2);
    this.fsDraw(this.ssaoB!.fbo, this.w2, this.h2);

    // Main lighting.
    this.drawLighting(this.hdr!.fbo, W, H, this.gb, eye, this.invViewProj, 1, 1, this.reflHDR!.tex, sIdx0, sIdx1, false, timeS);

    // Bloom (quarter res).
    gl.useProgram(this.pBright.p);
    this.texUnit(0, this.hdr!.tex);
    gl.uniform1f(this.pBright.u.uThreshold, BLOOM_THRESHOLD);
    this.fsDraw(this.bloomA!.fbo, this.w4, this.h4);
    gl.useProgram(this.pBlur.p);
    const bx = 1 / this.w4;
    const by = 1 / this.h4;
    for (let pass = 0; pass < 2; pass++) {
      this.texUnit(0, this.bloomA!.tex);
      gl.uniform2f(this.pBlur.u.uDir, bx, 0);
      this.fsDraw(this.bloomB!.fbo, this.w4, this.h4);
      this.texUnit(0, this.bloomB!.tex);
      gl.uniform2f(this.pBlur.u.uDir, 0, by);
      this.fsDraw(this.bloomA!.fbo, this.w4, this.h4);
    }

    // Composite (ACES + vignette + grain) and FXAA to the canvas.
    gl.useProgram(this.pComposite.p);
    this.texUnit(0, this.hdr!.tex);
    this.texUnit(1, this.bloomA!.tex);
    gl.uniform1f(this.pComposite.u.uBloomStrength, BLOOM_STRENGTH);
    gl.uniform1f(this.pComposite.u.uExposure, EXPOSURE);
    gl.uniform1f(this.pComposite.u.uTime, timeS);
    this.fsDraw(this.ldr!.fbo, W, H);
    gl.useProgram(this.pFXAA.p);
    this.texUnit(0, this.ldr!.tex);
    gl.uniform2f(this.pFXAA.u.uTexel, 1 / W, 1 / H);
    this.fsDraw(null, W, H);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
}
