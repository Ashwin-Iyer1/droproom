/**
 * MULTI-LOD INSTANCED CROWD RENDERER
 *
 * - Single shared GPU vertex + index buffer unpacked from mesh.bin across all avatars and 4 LODs
 * - CPU frustum culling & importance-weighted LOD selection with hysteresis + Bayer screen-space crossfade (zero popping)
 * - Physically plausible skin / cloth / hair shader built directly on DR_LIGHTING_PARS
 * - Dual top/bottom club wardrobe recolouring via cloth mask (zero visible clones)
 * - Coloured edge light, warm skin with a soft terminator, strand highlights on hair, sweat sheen, crowd AO, hair alpha-to-coverage
 * - Facial expressions as three morph targets per vertex (faces.bin), weighted per person
 */
import * as THREE from 'three';
import { CROWD_FACE_RANGE, CROWD_FACE_STRIDE, CROWD_VERTEX_STRIDE } from '../core/crowd-format';
import type { QualitySettings, StageContext } from '../core/types';
import { DR_LIGHTING_PARS } from '../render/lighting';
import type { CrowdAssets } from './loader';
import type { CrowdSimOutput } from './director';
import { hairTwins } from './hair-twins';
import { PERSON_PARS, type PersonData, type Rgb } from './person-data';
import type { PlacedPerson } from './placement';
import type { PosePass } from './pose-pass';

/** Tasteful club wardrobe top colours (linear RGB): heavy on blacks/charcoal/whites/denim, some tasteful neon pops */
const TOP_PALETTE: readonly Rgb[] = [
  [0.015, 0.016, 0.018], // 0: security matte black
  [0.012, 0.012, 0.014], // 1: jet black
  [0.022, 0.022, 0.026], // 2: washed black
  [0.036, 0.038, 0.044], // 3: charcoal
  [0.055, 0.056, 0.062], // 4: graphite
  [0.018, 0.020, 0.028], // 5: midnight black-blue
  [0.028, 0.024, 0.026], // 6: espresso black
  [0.044, 0.042, 0.040], // 7: dark ash
  [0.016, 0.018, 0.016], // 8: deep obsidian
  [0.068, 0.072, 0.080], // 9: slate grey
  [0.030, 0.032, 0.036], // 10: dark carbon
  [0.020, 0.018, 0.022], // 11: plum black
  [0.460, 0.450, 0.430], // 12: crisp off-white
  [0.400, 0.385, 0.360], // 13: warm cream
  [0.500, 0.503, 0.512], // 14: bright white tee
  [0.340, 0.345, 0.360], // 15: heather grey
  [0.360, 0.340, 0.310], // 16: bone / sand
  [0.240, 0.245, 0.255], // 17: stone grey
  [0.042, 0.082, 0.175], // 18: dark indigo denim
  [0.075, 0.145, 0.280], // 19: mid blue denim
  [0.180, 0.025, 0.045], // 20: deep burgundy
  [0.032, 0.095, 0.055], // 21: forest olive
  [0.240, 0.075, 0.028], // 22: burnt rust
  [0.025, 0.052, 0.140], // 23: club navy
  [0.280, 0.170, 0.095], // 24: camel tan
  [0.290, 0.075, 0.145], // 25: dusty berry
  [0.420, 0.035, 0.065], // 26: crimson red
  [0.045, 0.160, 0.560], // 27: electric cobalt
  [0.320, 0.045, 0.480], // 28: club violet
  [0.520, 0.040, 0.270], // 29: neon hot pink
  [0.040, 0.440, 0.370], // 30: neon cyber cyan
  [0.330, 0.480, 0.035], // 31: acid lime accent
];

/** Bottoms palette (linear RGB): mostly black, charcoal, and denim */
const BOT_PALETTE: readonly Rgb[] = [
  [0.015, 0.016, 0.018], // 0: security black
  [0.014, 0.014, 0.017], // 1: black jeans
  [0.024, 0.025, 0.029], // 2: washed black denim
  [0.038, 0.040, 0.046], // 3: dark charcoal
  [0.018, 0.020, 0.024], // 4: matte black
  [0.030, 0.030, 0.035], // 5: faded black
  [0.028, 0.056, 0.130], // 6: raw indigo denim
  [0.055, 0.105, 0.210], // 7: classic blue denim
  [0.095, 0.165, 0.290], // 8: light washed denim
  [0.042, 0.078, 0.165], // 9: dark blue denim
  [0.022, 0.026, 0.036], // 10: midnight jeans
  [0.060, 0.068, 0.050], // 11: dark olive cargo
  [0.140, 0.125, 0.105], // 12: stone khaki
  [0.085, 0.085, 0.092], // 13: grey denim
  [0.020, 0.020, 0.022], // 14: leather black
  [0.240, 0.235, 0.230], // 15: off-white trousers
];

export const topColour = (p: PlacedPerson): Rgb => TOP_PALETTE[p.topColorIndex % TOP_PALETTE.length];
export const bottomColour = (p: PlacedPerson): Rgb => BOT_PALETTE[p.bottomColorIndex % BOT_PALETTE.length];

const CROWD_VERT = /* glsl */ `
precision highp float;

in vec4 aNormalAo;
in vec4 aJoints;
in vec4 aWeights;
in vec3 aSmile;
in vec3 aShout;
in vec3 aClosed;

in vec2 iWho; // person, dither (1 = solid, 0..1 = fading in, negative = fading out)
${PERSON_PARS}
uniform highp sampler2D uPoseRow0;
uniform highp sampler2D uPoseRow1;
uniform highp sampler2D uPoseRow2;

out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
out float vAo;
out float vLocalY;
out float vSweat;
out float vDither;
out vec3 vTopCol;
out vec3 vBotCol;
out float vRecolorStr;
out float vWaistY;
out float vSkinTint;
out float vPhoneGlow;
out float vHairTint;
out float vIsBalcony;
out vec3 vForward;

void fetchBone(int b, int inst, out vec4 r0, out vec4 r1, out vec4 r2) {
  ivec2 tc = ivec2(b, inst);
  r0 = texelFetch(uPoseRow0, tc, 0);
  r1 = texelFetch(uPoseRow1, tc, 0);
  r2 = texelFetch(uPoseRow2, tc, 0);
}

void main() {
  int inst = int(iWho.x + 0.5);
  vec4 place = drLive(inst, 0);
  vec4 mood = drLive(inst, 1);
  vec4 top = drFixed(inst, 0);
  vec4 bottom = drFixed(inst, 1);
  vec4 looks = drFixed(inst, 2);
  ivec4 j = ivec4(aJoints + 0.5);
  vec4 w = aWeights;
  float wSum = w.x + w.y + w.z + w.w;
  if (wSum > 1e-4) w /= wSum;

  vec4 r0 = vec4(0.0), r1 = vec4(0.0), r2 = vec4(0.0);
  vec4 b0, b1, b2;
  if (w.x > 0.001) { fetchBone(j.x, inst, b0, b1, b2); r0 += b0 * w.x; r1 += b1 * w.x; r2 += b2 * w.x; }
  if (w.y > 0.001) { fetchBone(j.y, inst, b0, b1, b2); r0 += b0 * w.y; r1 += b1 * w.y; r2 += b2 * w.y; }
  if (w.z > 0.001) { fetchBone(j.z, inst, b0, b1, b2); r0 += b0 * w.z; r1 += b1 * w.z; r2 += b2 * w.z; }
  if (w.w > 0.001) { fetchBone(j.w, inst, b0, b1, b2); r0 += b0 * w.w; r1 += b1 * w.w; r2 += b2 * w.w; }

  vec3 face = (aSmile * mood.x + aShout * mood.y + aClosed * mood.z) * ${CROWD_FACE_RANGE.toFixed(3)};
  vec4 p4 = vec4(position + face, 1.0);
  vec3 skinnedPos = vec3(dot(r0, p4), dot(r1, p4), dot(r2, p4));
  vec3 bindN = aNormalAo.xyz;
  vec3 skinnedN = normalize(vec3(dot(r0.xyz, bindN), dot(r1.xyz, bindN), dot(r2.xyz, bindN)) + vec3(0.0, 1e-5, 0.0));

  float sc = looks.x;
  float h = place.w;
  float ch = cos(h), sh = sin(h);

  // Rotate around Y by heading (0 = facing +Z) and scale
  vec3 worldOff = vec3(
    skinnedPos.x * ch + skinnedPos.z * sh,
    skinnedPos.y,
    -skinnedPos.x * sh + skinnedPos.z * ch
  ) * sc;
  vec3 worldN = normalize(vec3(
    skinnedN.x * ch + skinnedN.z * sh,
    skinnedN.y,
    -skinnedN.x * sh + skinnedN.z * ch
  ));

  vec3 wp = place.xyz + worldOff;
  vWorldPos = wp;
  vNormal = worldN;
  vUv = uv;
  vAo = clamp(aNormalAo.w, 0.0, 1.0);
  vLocalY = position.y; // bind-pose height cleanly separates top/bottom clothes and head
  vSweat = mood.w;
  vDither = iWho.y;
  vTopCol = top.rgb;
  vBotCol = bottom.rgb;
  vRecolorStr = top.a;
  vWaistY = bottom.a;
  vSkinTint = looks.y;
  vPhoneGlow = drLive(inst, 2).x;
  vHairTint = looks.z;
  vIsBalcony = looks.w;
  vForward = vec3(sh, 0.0, ch);

  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const CROWD_FRAG = /* glsl */ `
precision highp float;

#if __VERSION__ >= 300
#ifndef texture2D
#define texture2D texture
#endif
#endif

${DR_LIGHTING_PARS}

uniform sampler2D uColorMap;
uniform sampler2D uDetailMap;
uniform float uAlphaToCoverage;

in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
in float vAo;
in float vLocalY;
in float vSweat;
in float vDither;
in vec3 vTopCol;
in vec3 vBotCol;
in float vRecolorStr;
in float vWaistY;
in float vSkinTint;
in float vPhoneGlow;
in float vHairTint;
in float vIsBalcony;
in vec3 vForward;

out vec4 fragColor;

float bayer4(vec2 p) {
  ivec2 c = ivec2(mod(p, 4.0));
  int idx = c.y * 4 + c.x;
  const float m[16] = float[16](
    0.0/16.0,  8.0/16.0,  2.0/16.0, 10.0/16.0,
   12.0/16.0,  4.0/16.0, 14.0/16.0,  6.0/16.0,
    3.0/16.0, 11.0/16.0,  1.0/16.0,  9.0/16.0,
   15.0/16.0,  7.0/16.0, 13.0/16.0,  5.0/16.0
  );
  return m[idx];
}

mat3 cotangentFrame(vec3 N, vec3 p, vec2 uv) {
  vec3 dp1 = dFdx(p);
  vec3 dp2 = dFdy(p);
  vec2 duv1 = dFdx(uv);
  vec2 duv2 = dFdy(uv);
  vec3 dp2perp = cross(dp2, N);
  vec3 dp1perp = cross(N, dp1);
  vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
  float maxLen = max(dot(T, T), dot(B, B));
  if (maxLen < 1e-10) return mat3(vec3(1.0, 0.0, 0.0), vec3(0.0, 1.0, 0.0), N);
  float invmax = inversesqrt(maxLen);
  return mat3(T * invmax, B * invmax, N);
}

/** strand highlight of one light: Kajiya-Kay, two shifted lobes (sharp and white, wide and hair coloured) */
vec2 hairLobes(vec3 T, vec3 N, vec3 V, vec3 L, float shift) {
  vec3 H = normalize(L + V);
  float a = dot(normalize(T + N * (shift - 0.10)), H);
  float b = dot(normalize(T + N * (shift + 0.14)), H);
  float lit = smoothstep(-0.25, 0.45, dot(N, L));
  return vec2(pow(max(1.0 - a * a, 0.0), 48.0), pow(max(1.0 - b * b, 0.0), 9.0)) * lit;
}

vec3 hairSpecular(vec3 wp, vec3 T, vec3 N, vec3 V, float shift, vec3 tint) {
  vec3 white = vec3(0.0), tinted = vec3(0.0);
  for (int i = 0; i < 5; i++) {
    float att;
    vec3 L = drWashDir(i, wp, att);
    vec2 k = hairLobes(T, N, V, L, shift);
    white += uDrWash[i] * (att * k.x);
    tinted += uDrWash[i] * (att * k.y);
  }
  vec3 pool;
  float focus;
  vec3 L = drPoolDirection(wp, pool, focus);
  vec2 k = hairLobes(T, N, V, L, shift) * focus;
  white += pool * k.x;
  tinted += pool * k.y;
  k = hairLobes(T, N, V, vec3(0.0, 0.62, 0.785), shift);
  white += uDrStrobe * k.x;
  tinted += uDrStrobe * k.y;
  return white * 0.035 + tinted * tint * 0.30;
}

void main() {
  // Smooth LOD crossfade via complementary screen-space Bayer dithering (zero popping)
  if (abs(vDither) < 0.995) {
    float b = bayer4(gl_FragCoord.xy);
    if (vDither > 0.0) {
      if (b >= vDither) discard;
    } else {
      if (b < -vDither) discard;
    }
  }

  vec4 colTex = texture(uColorMap, vUv);
  float alpha = colTex.a;
  // which quadrant of the atlas: hair cards bottom left, head top right
  float cardQuad = step(vUv.x, 0.5) * step(0.5, vUv.y);
  float headQuad = step(0.5, vUv.x) * step(vUv.y, 0.5);
  if (cardQuad > 0.5) {
    // averaged alpha in the smaller mip levels would make hair thinner with distance
    vec2 dx = dFdx(vUv) * 2048.0, dy = dFdy(vUv) * 2048.0;
    float mip = max(0.0, 0.5 * log2(max(max(dot(dx, dx), dot(dy, dy)), 1e-6)));
    alpha *= 1.0 + 0.22 * mip;
  }

  if (uAlphaToCoverage > 0.5) {
    // Crisp feathered alpha-to-coverage for hair cards under MSAA
    float fw = max(fwidth(alpha), 0.14);
    alpha = clamp((alpha - 0.36) / fw + 0.5, 0.0, 1.0);
    if (alpha < 0.04) discard;
  } else {
    if (alpha < 0.45) discard;
    alpha = 1.0;
  }

  vec4 det = texture(uDetailMap, vUv);
  float clothMask = det.a;
  float rough = clamp(det.b, 0.14, 0.96);

  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;

  // Tangent-space normal map perturbation (smoothly faded at far distance to prevent aliasing)
  float camDist = length(cameraPosition - vWorldPos);
  // Close single-texel alpha pinholes in cloth masks up close so bright shirt base pixels never dot dark tops
  if (clothMask < 0.5 && camDist < 12.0 && headQuad < 0.5 && cardQuad < 0.5) {
    vec2 px = vec2(1.0 / 1024.0);
    float aL = texture(uDetailMap, vUv + vec2(-px.x, 0.0)).a;
    float aR = texture(uDetailMap, vUv + vec2(px.x, 0.0)).a;
    float aU = texture(uDetailMap, vUv + vec2(0.0, -px.y)).a;
    float aD = texture(uDetailMap, vUv + vec2(0.0, px.y)).a;
    clothMask = max(clothMask, max(min(aL, aR), min(aU, aD)));
  }
  float nStrength = 1.0 - smoothstep(14.0, 28.0, camDist);
  if (nStrength > 0.02) {
    vec2 nxy = (det.rg * 2.0 - 1.0) * nStrength;
    float nz = sqrt(max(1.0 - dot(nxy, nxy), 0.05));
    mat3 TBN = cotangentFrame(N, vWorldPos, vUv);
    N = normalize(TBN * vec3(nxy, nz));
  }

  vec3 V = normalize(cameraPosition - vWorldPos);

  // Material: the atlas tells what a texel is. In the head quadrant only hair is rougher than 0.7 (see HAIR_ROUGHNESS in atlas.py)
  float isCloth = clothMask;
  float isHair = max(cardQuad, headQuad * smoothstep(0.62, 0.76, det.b));
  // shoes, belts and gear are neither recoloured nor skin: on the body they are rougher than any skin
  float isOther = (1.0 - headQuad) * (1.0 - cardQuad) * smoothstep(0.62, 0.70, det.b);
  float isSkin = (1.0 - isCloth) * (1.0 - isHair) * (1.0 - isOther);

  vec3 albedo = colTex.rgb;
  // Recolour clothing via mask with independent top / bottom club wardrobe colours
  if (isCloth > 0.01) {
    float topMix = smoothstep(vWaistY - 0.06, vWaistY + 0.06, vLocalY);
    vec3 targetCol = mix(vBotCol, vTopCol, topMix);
    float baseLum = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
    // Preserve folds, seams, and fabric grain while reaching true blacks, crisp whites, and vibrant club tones
    float shade = clamp(0.46 + baseLum * 1.12, 0.28, 1.42);
    albedo = mix(albedo, targetCol * shade, isCloth * vRecolorStr);
    // no fabric is whiter than a washed cotton shirt
    albedo = min(albedo, mix(vec3(1.0), vec3(0.56), isCloth));
  }
  // natural variation: skin a little lighter or darker, hair a little lighter, darker or redder
  albedo *= mix(vec3(1.0), vec3(1.0 + vSkinTint * 0.7, 1.0 + vSkinTint * 0.62, 1.0 + vSkinTint * 0.55), isSkin);
  albedo *= mix(vec3(1.0), vec3(1.0 + vHairTint * 0.55, 1.0 + vHairTint * 0.40, 1.0 + vHairTint * 0.28), isHair);

  // Self-darkening inside the dense crowd (baked vertex AO + floor occupancy AO / balcony height AO)
  float bakedAo = mix(0.32, 1.0, vAo);
  float envAo = mix(drCrowdAO(vWorldPos), mix(0.44, 1.0, smoothstep(0.08, 1.35, vLocalY)), vIsBalcony);
  float totalAo = bakedAo * envAo;

  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fresnel = pow(1.0 - ndv, 5.0);
  // light that comes from everywhere is what makes bodies look flat: take part of it away again where the surface faces down or away
  vec3 light = drDiffuse(vWorldPos, N) - uDrAmbient * (0.24 - 0.20 * N.y - 0.08 * dot(N, V));
  light = max(light, vec3(0.0));
  vec3 diffuse = light * albedo;
  vec3 spec;

  if (isHair > 0.5) {
    // Strands run down from the crown. Brightness variation of the texture breaks the highlight into locks
    vec3 along = abs(N.y) > 0.92 ? vec3(vForward.x, -0.25, vForward.z) : vec3(0.0, -1.0, 0.0);
    vec3 T = normalize(along - N * dot(along, N));
    float strand = dot(colTex.rgb, vec3(0.33));
    vec3 tint = sqrt(max(albedo, vec3(0.0)));
    spec = hairSpecular(vWorldPos, T, N, V, (fract(strand * 23.0) - 0.5) * 0.16, tint);
    diffuse *= 0.82;
  } else {
    // Keep skin naturally satin-matte rather than wet plastic under bright white drop strobes; sweat adds a controlled upper-body sheen
    float skinRough = mix(max(rough, 0.46), 0.37, vSweat * 0.65);
    float effRough = mix(rough, skinRough, isSkin);
    float f0 = mix(0.035, 0.026, isSkin);
    vec3 specCol = vec3(f0 + (1.0 - effRough) * fresnel * 0.14);
    spec = drSpecular(vWorldPos, N, V, effRough) * specCol;
    if (isSkin > 0.05) {
      // Skin: light bleeds around the terminator and comes back red. The smooth geometry normal carries the scattered part
      vec3 smoothN = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
      vec3 wide = drDiffuse(vWorldPos, normalize(smoothN + V * 0.45));
      vec3 scatter = max(wide - light, vec3(0.0)) * vec3(0.52, 0.17, 0.09);
      vec3 soft = light * vec3(0.86, 0.92, 0.94) + scatter;
      // blood under the skin keeps some warmth even in cyan or blue light, otherwise faces turn to chalk
      float lum = dot(light + scatter, vec3(0.30, 0.48, 0.22));
      soft = mix(soft, lum * vec3(1.32, 0.92, 0.76), 0.24);
      diffuse = mix(diffuse, soft * pow(albedo, vec3(1.06, 1.14, 1.18)) * 1.06, isSkin);
      // Sweat micro-sheen concentrated on face, neck and collarbones
      float sweatZone = smoothstep(1.12, 1.56, vLocalY);
      vec3 sweatSpec = drSpecular(vWorldPos, N, V, 0.28) * (0.012 * vSweat * sweatZone * isSkin);
      // Soft-compress extreme strobe specular spikes on skin so faces never turn glossy plastic
      vec3 skinSpec = spec + sweatSpec;
      spec = mix(spec, skinSpec / (1.0 + skinSpec * 1.6), isSkin);
    }
  }

  // Edge light from behind and above. It takes the colour of the surface: black hair stays black with a coloured line
  vec3 poolIrr;
  float poolFocus;
  drPoolDirection(vWorldPos, poolIrr, poolFocus);
  vec3 rimSrc = uDrWash[1] * 1.42 + (uDrWash[2] + uDrWash[3]) * 0.42 + uDrWash[4] * 0.36 + uDrStrobe * 0.28 + poolIrr * 0.52;
  float topBias = smoothstep(-0.25, 0.80, N.y);
  float edge = pow(1.0 - ndv, mix(3.4, 3.0, max(isHair, isCloth))) * (0.4 + 0.6 * topBias);
  vec3 rimTint = mix(albedo * 0.48 + 0.012, sqrt(max(albedo, vec3(0.0))) * 0.48, isHair);
  rimTint = mix(rimTint, albedo * vec3(0.62, 0.44, 0.38) + 0.012, isSkin);
  vec3 rim = rimSrc * edge * rimTint;
  // no single surface may get much brighter than white paper in the same light
  rim = min(rim, vec3(1.10));

  // Subtle ambient club reflection fill tinted by live washes (prevents crushed dead-black silhouette voids)
  vec3 envFill = uDrEnvTint * albedo * (0.07 + 0.04 * max(N.y, 0.0));

  vec3 color = (diffuse + spec + envFill) * totalAo + rim * mix(0.45, 1.0, envAo);

  // cool light of the own phone screen on face and chest
  if (vPhoneGlow > 0.01) {
    float faceZone = smoothstep(1.15, 1.55, vLocalY);
    float facing = max(0.0, dot(N, vForward) * 0.8 + 0.2);
    color += albedo * vec3(0.032, 0.042, 0.058) * (vPhoneGlow * faceZone * facing);
  }

  color = drApplyHaze(color, vWorldPos);
  fragColor = vec4(color, alpha);
}
`;

interface LodBucket {
  mesh: THREE.Mesh;
  geo: THREE.InstancedBufferGeometry;
  who: THREE.InstancedBufferAttribute;
  /** the part of `who` that is uploaded this frame, one object for ever */
  range: { start: number; count: number };
  count: number;
}

const LOD_THRESHOLDS: Record<QualitySettings['preset'], [number, number, number]> = {
  ultra: [11.5, 21.0, 33.0],
  high: [8.6, 17.0, 27.0],
  medium: [6.5, 14.0, 24.0],
  low: [0.0, 9.5, 18.5],
};

export class CrowdRenderer {
  readonly group = new THREE.Group();
  private readonly people: readonly PlacedPerson[];
  private readonly buckets: LodBucket[] = [];
  private readonly bucketLookup: LodBucket[][]; // [avatarIdx][lodIdx]
  private readonly materials: THREE.ShaderMaterial[] = [];

  // Shared GPU buffers (single copy across all avatars & LODs)
  private readonly sharedPos: THREE.BufferAttribute;
  private readonly sharedNormAo: THREE.BufferAttribute;
  private readonly sharedUv: THREE.BufferAttribute;
  private readonly sharedJoints: THREE.BufferAttribute;
  private readonly sharedWeights: THREE.BufferAttribute;
  private readonly sharedIndex: THREE.BufferAttribute;
  /** smile, shout, closed */
  private readonly sharedFaces: THREE.InterleavedBufferAttribute[];

  // Per-person smooth LOD hysteresis & crossfade state (zero runtime allocs)
  /** everybody, the closest to the booth first */
  private readonly order: Uint16Array;
  private readonly curLod: Uint8Array;
  private readonly prevLod: Uint8Array;
  private readonly lodBlend: Float32Array;
  private lastCamX = 1e9;
  private lastCamY = 1e9;
  private lastCamZ = 1e9;

  // Reusable frustum culling math objects (zero runtime allocs)
  private readonly frustum = new THREE.Frustum();
  private readonly projScreen = new THREE.Matrix4();
  private readonly planes = new Float32Array(24);
  private readonly camForward = new THREE.Vector3();

  private lodThresholds: [number, number, number];

  constructor(
    assets: CrowdAssets,
    people: readonly PlacedPerson[],
    posePass: PosePass,
    persons: PersonData,
    ctx: StageContext,
  ) {
    this.people = people;
    this.group.name = 'crowd-meshes';
    this.lodThresholds = LOD_THRESHOLDS[ctx.quality.preset];

    const n = people.length;
    this.order = Uint16Array.from(people.map((_, i) => i).sort((a, b) => people[a].frontDist - people[b].frontDist));
    this.curLod = new Uint8Array(n);
    this.prevLod = new Uint8Array(n);
    this.lodBlend = new Float32Array(n).fill(1);

    // Unpack mesh.bin into tight per-attribute typed arrays once at init
    const { vertexCount, indexOffsetBytes, indexCount } = assets.manifest.mesh;
    const dv = new DataView(assets.meshBuffer);
    const { vertices: twins, index: idxArr, lods } = hairTwins(assets.manifest, dv, new Uint32Array(assets.meshBuffer.slice(indexOffsetBytes, indexOffsetBytes + indexCount * 4)));
    const total = vertexCount + twins.length;
    const posArr = new Float32Array(total * 3);
    const normAoArr = new Int8Array(total * 4);
    const uvArr = new Uint16Array(total * 2);
    const jointsArr = new Uint8Array(total * 4);
    const weightsArr = new Uint8Array(total * 4);
    const facesArr = new Int8Array(total * CROWD_FACE_STRIDE);
    if (assets.faces) facesArr.set(assets.faces);

    for (let i = 0; i < total; i++) {
      const from = i < vertexCount ? i : twins[i - vertexCount];
      const side = i < vertexCount ? 1 : -1; // the twins look the other way
      const off = from * CROWD_VERTEX_STRIDE;
      posArr[i * 3 + 0] = dv.getFloat32(off + 0, true);
      posArr[i * 3 + 1] = dv.getFloat32(off + 4, true);
      posArr[i * 3 + 2] = dv.getFloat32(off + 8, true);

      normAoArr[i * 4 + 0] = Math.max(-127, dv.getInt8(off + 12)) * side;
      normAoArr[i * 4 + 1] = Math.max(-127, dv.getInt8(off + 13)) * side;
      normAoArr[i * 4 + 2] = Math.max(-127, dv.getInt8(off + 14)) * side;
      normAoArr[i * 4 + 3] = dv.getInt8(off + 15);

      uvArr[i * 2 + 0] = dv.getUint16(off + 16, true);
      uvArr[i * 2 + 1] = dv.getUint16(off + 18, true);

      jointsArr[i * 4 + 0] = dv.getUint8(off + 20);
      jointsArr[i * 4 + 1] = dv.getUint8(off + 21);
      jointsArr[i * 4 + 2] = dv.getUint8(off + 22);
      jointsArr[i * 4 + 3] = dv.getUint8(off + 23);

      weightsArr[i * 4 + 0] = dv.getUint8(off + 24);
      weightsArr[i * 4 + 1] = dv.getUint8(off + 25);
      weightsArr[i * 4 + 2] = dv.getUint8(off + 26);
      weightsArr[i * 4 + 3] = dv.getUint8(off + 27);

      if (from !== i) for (let k = 0; k < CROWD_FACE_STRIDE; k++) facesArr[i * CROWD_FACE_STRIDE + k] = facesArr[from * CROWD_FACE_STRIDE + k];
    }

    this.sharedPos = new THREE.BufferAttribute(posArr, 3);
    this.sharedNormAo = new THREE.BufferAttribute(normAoArr, 4, true);
    this.sharedUv = new THREE.BufferAttribute(uvArr, 2, true);
    this.sharedJoints = new THREE.BufferAttribute(jointsArr, 4, false);
    this.sharedWeights = new THREE.BufferAttribute(weightsArr, 4, true);
    this.sharedIndex = new THREE.BufferAttribute(idxArr, 1);
    const faceBuffer = new THREE.InterleavedBuffer(facesArr, CROWD_FACE_STRIDE);
    this.sharedFaces = [0, 4, 8].map((offset) => new THREE.InterleavedBufferAttribute(faceBuffer, 3, offset, true));

    // Count how many people use each avatarIndex to size buckets tightly
    const numAvatars = assets.manifest.avatars.length;
    const perAvatarCount = new Int32Array(numAvatars);
    for (let i = 0; i < n; i++) perAvatarCount[people[i].avatarIndex]++;

    const useA2C = ctx.quality.msaa > 0;
    this.bucketLookup = [];

    for (let a = 0; a < numAvatars; a++) {
      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: CROWD_VERT,
        fragmentShader: CROWD_FRAG,
        uniforms: {
          ...ctx.lighting.uniforms,
          ...persons.uniforms,
          uPoseRow0: { value: posePass.row0Texture },
          uPoseRow1: { value: posePass.row1Texture },
          uPoseRow2: { value: posePass.row2Texture },
          uColorMap: { value: assets.colorMaps[a] },
          uDetailMap: { value: assets.detailMaps[a] },
          uAlphaToCoverage: { value: useA2C ? 1.0 : 0.0 },
        },
        side: assets.isStandin ? THREE.DoubleSide : THREE.FrontSide,
        alphaToCoverage: useA2C,
        depthWrite: true,
        depthTest: true,
      });
      this.materials.push(mat);

      const cap = Math.max(1, perAvatarCount[a]);
      const lodRow: LodBucket[] = [];
      const lodCount = Math.min(4, lods[a].length);

      for (let l = 0; l < 4; l++) {
        const lodInfo = lods[a][Math.min(l, lodCount - 1)];
        const geo = new THREE.InstancedBufferGeometry();
        geo.setAttribute('position', this.sharedPos);
        geo.setAttribute('aNormalAo', this.sharedNormAo);
        geo.setAttribute('uv', this.sharedUv);
        geo.setAttribute('aJoints', this.sharedJoints);
        geo.setAttribute('aWeights', this.sharedWeights);
        geo.setAttribute('aSmile', this.sharedFaces[0]);
        geo.setAttribute('aShout', this.sharedFaces[1]);
        geo.setAttribute('aClosed', this.sharedFaces[2]);
        geo.setIndex(this.sharedIndex);
        geo.setDrawRange(lodInfo.firstIndex, lodInfo.indexCount);

        const who = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2).setUsage(THREE.DynamicDrawUsage);
        const range = { start: 0, count: 0 };
        who.updateRanges.push(range);
        // three empties the list after every upload, and filling it again 96 times per frame is garbage. It stays as it is
        who.clearUpdateRanges = () => undefined;
        geo.setAttribute('iWho', who);
        geo.instanceCount = 0;

        const mesh = new THREE.Mesh(geo, mat);
        mesh.frustumCulled = false; // We perform tight per-person CPU frustum culling every frame
        mesh.visible = false;
        // near people first: what they hide is then never shaded
        mesh.renderOrder = l - 8;
        this.group.add(mesh);

        const bucket: LodBucket = { mesh, geo, who, range, count: 0 };
        this.buckets.push(bucket);
        lodRow.push(bucket);
      }
      this.bucketLookup.push(lodRow);
    }
  }

  applyQuality(quality: QualitySettings): void {
    this.lodThresholds = LOD_THRESHOLDS[quality.preset];
    const useA2C = quality.msaa > 0;
    for (const m of this.materials) {
      m.alphaToCoverage = useA2C;
      m.uniforms.uAlphaToCoverage.value = useA2C ? 1.0 : 0.0;
    }
  }

  /** fade: 0 = solid, 1 = fading in, -1 = fading out */
  private add(bucket: LodBucket, person: number, fade: number): void {
    const o = bucket.count++ * 2;
    const who = bucket.who.array;
    who[o] = person;
    who[o + 1] = fade === 0 ? 1 : fade * this.lodBlend[person];
  }

  /** Frustum cull, select LOD with hysteresis + smooth crossfade, and upload instance buffers */
  update(sim: CrowdSimOutput, camera: THREE.PerspectiveCamera, dt: number): void {
    // Update camera frustum (zero allocations)
    camera.updateMatrixWorld();
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreen);
    const planes = this.planes;
    for (let k = 0; k < 6; k++) {
      const plane = this.frustum.planes[k];
      planes[k * 4] = plane.normal.x;
      planes[k * 4 + 1] = plane.normal.y;
      planes[k * 4 + 2] = plane.normal.z;
      planes[k * 4 + 3] = plane.constant;
    }
    camera.getWorldDirection(this.camForward);

    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;
    const mx = cx - this.lastCamX;
    const my = cy - this.lastCamY;
    const mz = cz - this.lastCamZ;
    const camMovedSq = mx * mx + my * my + mz * mz;
    const snapLods = camMovedSq > 4.0; // Snap immediately on camera preset cuts so screenshots show zero mid-fade dither
    this.lastCamX = cx; this.lastCamY = cy; this.lastCamZ = cz;

    for (let b = 0; b < this.buckets.length; b++) this.buckets[b].count = 0;

    const t0 = this.lodThresholds[0];
    const t1 = this.lodThresholds[1];
    const t2 = this.lodThresholds[2];
    const hyst = 1.4;
    const fadeSpeed = dt / 0.32;
    const n = sim.count;

    for (let k = 0; k < n; k++) {
      const i = this.order[k];
      const p = this.people[i];
      const wx = sim.posX[i];
      const wy = sim.posY[i];
      const wz = sim.posZ[i];

      // Per-person frustum sphere test (generous radius covers raised arms/jumps)
      let outside = false;
      for (let k = 0; k < 24 && !outside; k += 4) outside = planes[k] * wx + planes[k + 1] * (wy + 1.05) + planes[k + 2] * wz + planes[k + 3] < -1.15;
      if (outside) continue;

      const dx = wx - cx;
      const dy = wy + 1.1 - cy;
      const dz = wz - cz;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

      // Importance weighting: center-of-frame people, front-row barrier, and shoulder riders stay higher LOD slightly further
      const invD = 1 / Math.max(0.1, dist);
      const centerDot = (dx * this.camForward.x + dy * this.camForward.y + dz * this.camForward.z) * invD;
      const importanceBonus =
        (centerDot > 0.92 ? 1.4 : 0) +
        (p.role === 'rider' || p.role === 'barrier' ? 1.6 : 0) +
        (p.signIndex >= 0 ? 1.2 : 0);
      const effDist = Math.max(0, dist - importanceBonus);

      let targetLod: number;
      if (effDist < t0) targetLod = 0;
      else if (effDist < t1) targetLod = 1;
      else if (effDist < t2) targetLod = 2;
      else targetLod = 3;

      if (snapLods) {
        this.curLod[i] = targetLod;
        this.prevLod[i] = targetLod;
        this.lodBlend[i] = 1.0;
      } else {
        const cur = this.curLod[i];
        if (targetLod !== cur && this.lodBlend[i] >= 0.99) {
          // Apply hysteresis margin to prevent oscillation on LOD boundaries
          const boundary = targetLod > cur ? (cur === 0 ? t0 : cur === 1 ? t1 : t2) + hyst : (targetLod === 0 ? t0 : targetLod === 1 ? t1 : t2) - hyst;
          if ((targetLod > cur && effDist > boundary) || (targetLod < cur && effDist < boundary)) {
            this.prevLod[i] = cur;
            this.curLod[i] = targetLod;
            this.lodBlend[i] = 0.01;
          }
        }
        if (this.lodBlend[i] < 1.0) {
          this.lodBlend[i] = Math.min(1.0, this.lodBlend[i] + fadeSpeed);
        }
      }

      const lodRow = this.bucketLookup[p.avatarIndex];
      const blend = this.lodBlend[i];
      if (blend >= 0.995 || this.prevLod[i] === this.curLod[i]) {
        this.add(lodRow[this.curLod[i]], i, 0);
      } else {
        this.add(lodRow[this.curLod[i]], i, 1);
        this.add(lodRow[this.prevLod[i]], i, -1);
      }
    }

    for (let b = 0; b < this.buckets.length; b++) {
      const bk = this.buckets[b];
      bk.geo.instanceCount = bk.count;
      bk.mesh.visible = bk.count > 0;
      if (bk.count > 0) {
        bk.range.count = bk.count * 2;
        bk.who.needsUpdate = true;
      }
    }
  }

  dispose(): void {
    for (const bk of this.buckets) bk.geo.dispose();
    for (const m of this.materials) m.dispose();
  }
}
