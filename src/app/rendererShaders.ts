// GLSL ES 3.00 shader sources for the WebGL2 deferred walk renderer.
//
// Pass order: shadow maps (depth-only) -> G-buffer (arch / props / troffer lenses) ->
// SSAO + blur -> planar reflection pass (mirrored camera, half res) -> fullscreen PBR lighting
// (Cook-Torrance, bounce ambient, haze in-scatter, reflection) -> bloom -> ACES composite -> FXAA.

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

/* ------------------------------------------------------------------ */
/* Fullscreen triangle                                                 */
/* ------------------------------------------------------------------ */

export const FS_VS = `${HEAD}out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const EMPTY_FS = `${HEAD}void main() {}`;

/* ------------------------------------------------------------------ */
/* Shared colour / normal helpers                                      */
/* ------------------------------------------------------------------ */

const COMMON = `
vec3 lin2srgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
vec3 srgb2lin(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
vec2 octEncode(vec3 n) {
  n /= (abs(n.x) + abs(n.y) + abs(n.z) + 1e-6);
  n.xz = n.y >= 0.0 ? n.xz : (1.0 - abs(n.zx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.z >= 0.0 ? 1.0 : -1.0);
  return n.xz * 0.5 + 0.5;
}
vec3 octDecode(vec2 e) {
  e = e * 2.0 - 1.0;
  vec3 v = vec3(e.x, 1.0 - abs(e.x) - abs(e.y), e.y);
  if (v.y < 0.0) v.xz = (1.0 - abs(v.zx)) * vec2(v.x >= 0.0 ? 1.0 : -1.0, v.z >= 0.0 ? 1.0 : -1.0);
  return normalize(v);
}
`;

/** World-space UV + tangent frame for a face of the given normal (bevel-free axis mapping). */
const SURFACE_UV = `
void worldUV(vec3 P, vec3 N, out vec2 uv, out vec3 T, out vec3 B) {
  vec3 an = abs(N);
  if (an.y > an.x && an.y > an.z) {
    uv = N.y > 0.0 ? vec2(P.x, -P.z) : vec2(P.x, P.z);
    T = vec3(1.0, 0.0, 0.0);
    B = vec3(0.0, 0.0, N.y > 0.0 ? -1.0 : 1.0);
  } else if (an.x > an.z) {
    float s = N.x >= 0.0 ? 1.0 : -1.0;
    uv = vec2(P.z, -P.y);
    T = vec3(0.0, 0.0, s);
    B = vec3(0.0, -1.0, 0.0);
  } else {
    float s = N.z >= 0.0 ? 1.0 : -1.0;
    uv = vec2(P.x, -P.y);
    T = vec3(-s, 0.0, 0.0);
    B = vec3(0.0, -1.0, 0.0);
  }
}
`;

/* ------------------------------------------------------------------ */
/* Architecture G-buffer                                               */
/* ------------------------------------------------------------------ */

export const GBUF_ARCH_VS = `${HEAD}
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aNrm;
layout(location=2) in vec4 aTint;
uniform mat4 uViewProj;
uniform float uMirrorY;
out vec3 vPos;
out vec3 vNrm;
out vec3 vTint;
void main() {
  vPos = aPos;
  vNrm = normalize(aNrm.xyz) * vec3(1.0, uMirrorY, 1.0);
  vTint = aTint.rgb * 2.0;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}`;

export const GBUF_ARCH_FS = `${HEAD}
${COMMON}
${SURFACE_UV}
uniform sampler2D uAlbedo;
uniform sampler2D uNormalT;
uniform sampler2D uORMT;
uniform sampler2D uWear;
uniform float uTile;
uniform vec3 uTint;
uniform float uRoughMul;
uniform float uRoughAdd;
uniform float uNormalStr;
uniform float uWet;
uniform int uWearMode;
uniform int uUseWear;
uniform float uPrepSize;
uniform vec2 uPrepOff;
in vec3 vPos;
in vec3 vNrm;
in vec3 vTint;
layout(location=0) out vec4 oAlbAO;
layout(location=1) out vec4 oNrmRough;
layout(location=2) out vec4 oEmis;
layout(location=3) out vec4 oBounce;
void main() {
  vec3 N = normalize(vNrm);
  vec2 uv; vec3 T; vec3 B;
  worldUV(vPos, N, uv, T, B);
  vec2 tuv = uv / uTile;
  vec3 alb = texture(uAlbedo, tuv).rgb * uTint;
  vec3 orm = texture(uORMT, tuv).rgb;
  vec3 nm = texture(uNormalT, tuv).xyz * 2.0 - 1.0;
  nm.xy *= uNormalStr;
  vec3 nW = normalize(T * nm.x + B * nm.y + N * nm.z);
  float rough = clamp(orm.g * uRoughMul + uRoughAdd, 0.04, 1.0);

  float wear = 0.0;
  float wet = 0.0;
  if (uUseWear == 1) {
    vec2 wuv = (vPos.xz - uPrepOff) / uPrepSize;
    if (uWearMode == 2) wuv -= vNrm.xz * 0.5;
    vec4 w = texture(uWear, wuv);
    if (uWearMode == 1) { wear = w.r; wet = w.g * uWet; }
    else if (uWearMode == 2) { wear = w.b; }
    else if (uWearMode == 3) { wear = w.a; }
  }
  if (wear > 0.002) {
    float w = clamp(wear, 0.0, 1.0);
    float l = dot(alb, vec3(0.299, 0.587, 0.114));
    vec3 dirty = mix(alb, vec3(l) * vec3(0.7, 0.63, 0.5), 0.55) * 0.7;
    alb = mix(alb, dirty, w);
    rough = mix(rough, min(rough, 0.5), w * 0.35);
  }
  if (wet > 0.002) {
    float w = clamp(wet, 0.0, 1.0);
    alb *= 1.0 - 0.32 * w;
    rough = mix(rough, 0.05, w * 0.9);
  }
  // Splash grime along wall bases: darker, slightly glossy band fading up to ~0.85 m.
  if (abs(N.y) < 0.5) {
    float baseG = 1.0 - smoothstep(0.0, 0.85, vPos.y);
    float mott = 0.85 + 0.15 * orm.r;
    alb *= mix(1.0, 0.58 * mott, baseG * 0.9);
    rough = mix(rough, min(rough, 0.55), baseG * 0.45);
  }
  oAlbAO = vec4(lin2srgb(alb), 1.0);
  oNrmRough = vec4(octEncode(nW), rough, 0.0);
  oEmis = vec4(0.0, 0.0, 0.0, 1.0);
  oBounce = vec4(vTint * 0.5, 1.0);
}`;

/* ------------------------------------------------------------------ */
/* Prop G-buffer                                                       */
/* ------------------------------------------------------------------ */

export const GBUF_PROP_VS = `${HEAD}
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aNrm;
layout(location=2) in vec2 aUv;
layout(location=3) in vec4 aCol;
uniform mat4 uViewProj;
uniform float uMirrorY;
out vec3 vPos;
out vec3 vNrm;
out vec2 vUv;
out vec3 vCol;
void main() {
  vPos = aPos;
  vNrm = normalize(aNrm.xyz) * vec3(1.0, uMirrorY, 1.0);
  vUv = aUv;
  vCol = aCol.rgb;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}`;

export const GBUF_PROP_FS = `${HEAD}
${COMMON}
${SURFACE_UV}
uniform sampler2D uAlbedo;
uniform sampler2D uNormalT;
uniform sampler2D uORMT;
uniform sampler2D uArt;
uniform float uTile;
uniform vec3 uTint;
uniform float uRoughBase;
uniform float uNormalStr;
uniform float uMetal;
uniform float uEmissive;
uniform int uUseArt;
in vec3 vPos;
in vec3 vNrm;
in vec2 vUv;
in vec3 vCol;
layout(location=0) out vec4 oAlbAO;
layout(location=1) out vec4 oNrmRough;
layout(location=2) out vec4 oEmis;
layout(location=3) out vec4 oBounce;
void main() {
  vec3 N = normalize(vNrm);
  vec3 alb;
  vec3 nW;
  float rough;
  float metal = uMetal;
  vec3 emis = vec3(0.0);
  if (uUseArt == 1) {
    alb = texture(uArt, vUv).rgb * vCol;
    nW = N;
    rough = uRoughBase;
    emis = alb * uEmissive;
  } else {
    vec2 uv; vec3 T; vec3 B;
    worldUV(vPos, N, uv, T, B);
    vec2 tuv = uv / uTile;
    alb = texture(uAlbedo, tuv).rgb * uTint * vCol;
    vec3 orm = texture(uORMT, tuv).rgb;
    vec3 nm = texture(uNormalT, tuv).xyz * 2.0 - 1.0;
    nm.xy *= uNormalStr;
    nW = normalize(T * nm.x + B * nm.y + N * nm.z);
    rough = clamp(uRoughBase + (orm.g - 0.5) * 0.22, 0.05, 1.0);
    emis = alb * uEmissive;
  }
  oAlbAO = vec4(lin2srgb(alb), 1.0);
  oNrmRough = vec4(octEncode(nW), rough, metal);
  oEmis = vec4(min(emis / 4.0, vec3(3.98)), 1.0);
  oBounce = vec4(0.135, 0.13, 0.118, 1.0);
}`;

/* ------------------------------------------------------------------ */
/* Troffer diffuser lenses (dynamic per-frame quads)                   */
/* ------------------------------------------------------------------ */

export const LENS_VS = `${HEAD}
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUv;
layout(location=2) in vec3 aCol;
uniform mat4 uViewProj;
uniform float uMirrorY;
out vec3 vPos;
out vec2 vUv;
out vec3 vCol;
void main() {
  vPos = aPos;
  vUv = aUv;
  vCol = aCol;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}`;

export const LENS_FS = `${HEAD}
${COMMON}
uniform float uMirrorY;
in vec3 vPos;
in vec2 vUv;
in vec3 vCol;
layout(location=0) out vec4 oAlbAO;
layout(location=1) out vec4 oNrmRough;
layout(location=2) out vec4 oEmis;
layout(location=3) out vec4 oBounce;
void main() {
  float lit = clamp(max(vCol.r, max(vCol.g, vCol.b)), 0.0, 1.0);
  vec2 q = vUv * 2.0 - 1.0;
  float r2 = dot(q, q);
  // Prismatic diffuser: brighter in the middle, plus faint louver lines.
  float prof = (0.62 + 0.38 * (1.0 - r2 * 0.8)) * (0.9 + 0.1 * smoothstep(0.02, 0.12, abs(fract(vUv.y * 6.0) - 0.5)));
  vec3 lensOff = vec3(0.13, 0.13, 0.12);
  vec3 lensOn = vec3(0.93, 0.92, 0.86) * (0.55 + 0.45 * vCol / max(max(vCol.r, max(vCol.g, vCol.b)), 0.001));
  vec3 alb = mix(lensOff, lensOn, lit);
  vec3 emis = vCol * 2.7 * prof * smoothstep(0.04, 0.35, lit);
  oAlbAO = vec4(lin2srgb(alb), 1.0);
  oNrmRough = vec4(octEncode(vec3(0.0, -uMirrorY, 0.0)), 0.32, 0.0);
  oEmis = vec4(emis / 4.0, 1.0);
  oBounce = vec4(0.135, 0.13, 0.118, 1.0);
}`;

/* ------------------------------------------------------------------ */
/* SSAO + blur                                                         */
/* ------------------------------------------------------------------ */

export const SSAO_FS = `${HEAD}
${COMMON}
uniform sampler2D uDepth;
uniform sampler2D uNrm;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform mat3 uViewRot;
uniform float uRadius;
uniform vec2 uAoRes;
out vec4 oCol;
const vec3 K[12] = vec3[12](
  vec3(0.132, 0.028, 0.076), vec3(-0.204, 0.154, 0.196), vec3(0.064, -0.161, 0.138),
  vec3(-0.294, 0.036, 0.162), vec3(0.271, -0.252, 0.406), vec3(-0.107, 0.373, 0.392),
  vec3(0.455, 0.176, 0.214), vec3(-0.459, -0.143, 0.462), vec3(0.201, -0.436, 0.522),
  vec3(-0.055, 0.545, 0.442), vec3(0.553, -0.365, 0.618), vec3(-0.612, 0.136, 0.556)
);
void main() {
  vec2 uv = gl_FragCoord.xy / uAoRes;
  float d = texture(uDepth, uv).r;
  if (d >= 0.99999) { oCol = vec4(1.0); return; }
  vec4 vp = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec3 P = vp.xyz / vp.w;
  vec3 Nv = normalize(uViewRot * octDecode(texture(uNrm, uv).rg));
  float rnd = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float ang = rnd * 6.2831853;
  vec3 rv = vec3(cos(ang), sin(ang), 0.0);
  vec3 T = normalize(rv - Nv * dot(rv, Nv));
  vec3 B = cross(Nv, T);
  mat3 TBN = mat3(T, B, Nv);
  float occ = 0.0;
  for (int i = 0; i < 12; i++) {
    float sc = uRadius * mix(0.28, 1.0, float(i) / 11.0);
    vec3 sp = P + TBN * (K[i] * sc);
    vec4 c = uProj * vec4(sp, 1.0);
    if (c.w <= 0.0) continue;
    vec2 suv = (c.xy / c.w) * 0.5 + 0.5;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
    float sd = texture(uDepth, suv).r;
    vec4 spv = uInvProj * vec4(suv * 2.0 - 1.0, sd * 2.0 - 1.0, 1.0);
    float sceneZ = spv.z / spv.w;
    float diff = sceneZ - sp.z;
    float range = 1.0 - smoothstep(0.0, uRadius, abs(P.z - sceneZ));
    if (diff > 0.03 && diff < uRadius * 1.6) occ += range;
  }
  float ao = clamp(1.0 - (occ / 12.0) * 1.35, 0.0, 1.0);
  oCol = vec4(vec3(ao), 1.0);
}`;

export const SSAO_BLUR_FS = `${HEAD}
uniform sampler2D uSrc;
uniform sampler2D uDepth;
uniform vec2 uTexel;
out vec4 oCol;
void main() {
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(uSrc, 0));
  float cd = texture(uDepth, uv).r;
  float sum = 0.0;
  float wsum = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 o = vec2(float(x), float(y)) * uTexel;
      float w = (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0);
      float sd = texture(uDepth, uv + o).r;
      w *= 1.0 / (1.0 + 600.0 * abs(sd - cd));
      sum += texture(uSrc, uv + o).r * w;
      wsum += w;
    }
  }
  oCol = vec4(vec3(sum / max(wsum, 1e-4)), 1.0);
}`;

/* ------------------------------------------------------------------ */
/* Fullscreen PBR lighting                                             */
/* ------------------------------------------------------------------ */

export const LIGHT_FS = `${HEAD}
${COMMON}
#define NL 24
uniform sampler2D uAlbAO;
uniform sampler2D uNrmRough;
uniform sampler2D uEmis;
uniform sampler2D uBounce;
uniform sampler2D uDepth;
uniform sampler2D uSSAO;
uniform sampler2D uRefl;
uniform sampler2D uShadow0;
uniform sampler2D uShadow1;
uniform mat4 uInvViewProj;
uniform mat4 uViewProjR;
uniform mat4 uShadowVP0;
uniform mat4 uShadowVP1;
uniform vec3 uCamPos;
uniform vec4 uLPos[NL];
uniform vec4 uLCol[NL];
uniform int uLCount;
uniform int uShadowIdx0;
uniform int uShadowIdx1;
uniform int uUseSSAO;
uniform int uUseRefl;
uniform float uAmbScale;
uniform vec3 uHaze;
uniform float uHazeLin;
uniform float uHazeQuad;
uniform float uScatGain;
in vec2 vUv;
out vec4 oCol;

float shadowTap(sampler2D sm, mat4 vp, vec3 P, vec3 N) {
  vec4 sp = vp * vec4(P + N * 0.05, 1.0);
  vec3 sc = sp.xyz / sp.w * 0.5 + 0.5;
  if (sp.w <= 0.0 || sc.x < 0.0 || sc.x > 1.0 || sc.y < 0.0 || sc.y > 1.0 || sc.z > 1.0) return 1.0;
  float bias = 0.0026;
  vec2 texel = vec2(1.0 / 1024.0);
  float lit = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float d = texture(sm, sc.xy + vec2(float(x), float(y)) * texel * 1.25).r;
      lit += (sc.z - bias <= d) ? 1.0 : 0.0;
    }
  }
  return lit / 9.0;
}

void main() {
  float depth = texture(uDepth, vUv).r;
  if (depth >= 0.99999) {
    oCol = vec4(uHaze, 1.0);
    return;
  }
  vec4 wp = uInvViewProj * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec3 P = wp.xyz / wp.w;
  vec4 albA = texture(uAlbAO, vUv);
  vec3 alb = srgb2lin(albA.rgb);
  vec4 nr = texture(uNrmRough, vUv);
  vec3 N = octDecode(nr.rg);
  float rough = clamp(nr.b, 0.045, 1.0);
  float metal = nr.a;
  vec3 emis = texture(uEmis, vUv).rgb * 4.0;
  vec3 bounce = texture(uBounce, vUv).rgb * 2.0;
  float aoT = albA.a;
  float aoS = uUseSSAO == 1 ? texture(uSSAO, vUv).r : 1.0;
  float ao = aoT * mix(1.0, aoS, 0.9);
  vec3 V = normalize(uCamPos - P);
  float NoV = clamp(dot(N, V), 0.0, 1.0);
  vec3 F0 = mix(vec3(0.04), alb, metal);

  // Bounce ambient + rough Fresnel rim from the room light.
  vec3 col = alb * bounce * uAmbScale * (1.0 - 0.3 * rough) * ao;
  float fres = pow(1.0 - NoV, 5.0);
  col += bounce * uAmbScale * mix(0.04, 0.55, fres) * (1.0 - rough) * ao;

  float dist = length(P - uCamPos);
  vec3 scat = vec3(0.0);
  for (int i = 0; i < NL; i++) {
    if (i >= uLCount) break;
    vec4 lp = uLPos[i];
    vec3 lv = lp.xyz - P;
    float d2 = dot(lv, lv);
    float rad = lp.w;
    if (d2 > rad * rad) continue;
    float d = sqrt(d2);
    vec3 L = lv / d;
    float ndl = max(dot(N, L), 0.0);
    float win = clamp(1.0 - d2 / (rad * rad), 0.0, 1.0);
    win *= win;
    float atten = win / (1.0 + 0.5 * d2);
    // Haze in-scatter: broad, soft glow around live lamps.
    scat += uLCol[i].rgb * uLCol[i].w * exp(-d * 0.2) * 0.03;
    if (ndl <= 0.0) continue;
    float sh = 1.0;
    if (i == uShadowIdx0) sh = shadowTap(uShadow0, uShadowVP0, P, N);
    else if (i == uShadowIdx1) sh = shadowTap(uShadow1, uShadowVP1, P, N);
    vec3 radiance = uLCol[i].rgb * (uLCol[i].w * atten * sh);
    vec3 H = normalize(L + V);
    float NoH = max(dot(N, H), 0.0);
    float VoH = max(dot(V, H), 0.0);
    float a = rough * rough;
    float a2 = a * a;
    float dd = NoH * NoH * (a2 - 1.0) + 1.0;
    float D = a2 / (3.14159 * dd * dd + 1e-5);
    float k = (rough + 1.0) * (rough + 1.0) * 0.125;
    float G = (ndl / (ndl * (1.0 - k) + k)) * (NoV / (NoV * (1.0 - k) + k));
    vec3 F = F0 + (1.0 - F0) * pow(1.0 - VoH, 5.0);
    vec3 spec = D * G * F / (4.0 * ndl * NoV + 1e-4);
    col += radiance * (alb * (1.0 - metal) * 0.31831 + spec) * ndl;
  }

  // Planar floor reflection (wet / glossy floors), blurred by roughness via mip level.
  if (uUseRefl == 1 && N.y > 0.55 && P.y < 0.9 && rough < 0.82) {
    vec4 rc = uViewProjR * vec4(P + vec3(0.0, 0.012, 0.0), 1.0);
    if (rc.w > 0.0) {
      vec2 ruv = rc.xy / rc.w * 0.5 + 0.5;
      if (ruv.x > 0.0 && ruv.x < 1.0 && ruv.y > 0.0 && ruv.y < 1.0) {
        float lod = rough * 6.5;
        vec3 r = textureLod(uRefl, ruv, lod).rgb;
        float F = 0.04 + 0.96 * pow(1.0 - NoV, 5.0);
        float gloss = 1.0 - rough;
        float kR = F * gloss * gloss * 4.2 * (1.0 - metal) * smoothstep(0.82, 0.35, rough);
        col += r * kR * mix(1.0, ao, 0.4);
      }
    }
  }

  col += emis;

  // Exponential haze with lamp in-scatter.
  float ext = exp(-(dist * uHazeLin + dist * dist * uHazeQuad));
  vec3 haze = uHaze + scat * uScatGain;
  col = col * ext + haze * (1.0 - ext);
  oCol = vec4(col, 1.0);
}`;

/* ------------------------------------------------------------------ */
/* Bloom                                                               */
/* ------------------------------------------------------------------ */

export const BRIGHT_FS = `${HEAD}
uniform sampler2D uSrc;
uniform float uThreshold;
in vec2 vUv;
out vec4 oCol;
void main() {
  vec3 c = texture(uSrc, vUv).rgb;
  float br = max(c.r, max(c.g, c.b));
  float k = max(br - uThreshold, 0.0) / max(br, 1e-4);
  oCol = vec4(min(c * k, vec3(14.0)), 1.0);
}`;

export const BLUR_FS = `${HEAD}
uniform sampler2D uSrc;
uniform vec2 uDir;
in vec2 vUv;
out vec4 oCol;
void main() {
  vec3 c = texture(uSrc, vUv).rgb * 0.227027;
  c += (texture(uSrc, vUv + uDir * 1.384615).rgb + texture(uSrc, vUv - uDir * 1.384615).rgb) * 0.316216;
  c += (texture(uSrc, vUv + uDir * 3.230769).rgb + texture(uSrc, vUv - uDir * 3.230769).rgb) * 0.070270;
  oCol = vec4(c, 1.0);
}`;

/* ------------------------------------------------------------------ */
/* Composite (ACES + vignette + grain) and FXAA                        */
/* ------------------------------------------------------------------ */

export const COMPOSITE_FS = `${HEAD}
uniform sampler2D uHDR;
uniform sampler2D uBloom;
uniform float uBloomStrength;
uniform float uExposure;
uniform float uTime;
in vec2 vUv;
out vec4 oCol;
vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
float hash(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}
void main() {
  vec3 hdr = texture(uHDR, vUv).rgb;
  vec3 bloom = texture(uBloom, vUv).rgb;
  hdr += bloom * uBloomStrength;
  hdr *= uExposure;
  vec3 c = aces(hdr);
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = clamp(mix(vec3(lum), c, 1.16), 0.0, 1.0);
  vec2 q = vUv - 0.5;
  c *= 1.0 - dot(q, q) * 0.42;
  float g = (hash(gl_FragCoord.xy + uTime * 61.7) - 0.5) * 0.028;
  c = clamp(c + g * (1.0 - 0.45 * dot(c, vec3(0.3333))), 0.0, 1.0);
  oCol = vec4(pow(c, vec3(1.0 / 2.2)), 1.0);
}`;

export const FXAA_FS = `${HEAD}
uniform sampler2D uSrc;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 oCol;
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
void main() {
  vec3 rgbM = texture(uSrc, vUv).rgb;
  float lM = luma(rgbM);
  float lNW = luma(texture(uSrc, vUv + vec2(-1.0, 1.0) * uTexel).rgb);
  float lNE = luma(texture(uSrc, vUv + vec2(1.0, 1.0) * uTexel).rgb);
  float lSW = luma(texture(uSrc, vUv + vec2(-1.0, -1.0) * uTexel).rgb);
  float lSE = luma(texture(uSrc, vUv + vec2(1.0, -1.0) * uTexel).rgb);
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  if (lMax - lMin < max(0.0312, lMax * 0.125)) { oCol = vec4(rgbM, 1.0); return; }
  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
  float rcp = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = clamp(dir * rcp, vec2(-8.0), vec2(8.0)) * uTexel;
  vec3 rgbA = 0.5 * (texture(uSrc, vUv + dir * (1.0 / 3.0 - 0.5)).rgb + texture(uSrc, vUv + dir * (2.0 / 3.0 - 0.5)).rgb);
  vec3 rgbB = rgbA * 0.5 + 0.25 * (texture(uSrc, vUv + dir * -0.5).rgb + texture(uSrc, vUv + dir * 0.5).rgb);
  float lB = luma(rgbB);
  oCol = vec4((lB < lMin || lB > lMax) ? rgbA : rgbB, 1.0);
}`;
