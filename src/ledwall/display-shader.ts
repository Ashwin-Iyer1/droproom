/**
 * Physical LED wall display shader + modular cabinet housing.
 * Features:
 * - Visible RGB/square LED pixel grid & 0.5m modular cabinet tile seams up close
 * - Screen-space derivative (fwidth) anti-aliasing so there is zero moire/shimmer at distance
 * - HDR emissive brightness (~2.0-3.8) + dark matte louver black level lit by DR_LIGHTING_PARS + haze
 */
import * as THREE from 'three';
import { DR_LIGHTING_PARS, type StageLighting } from '../render/lighting';

export const LED_DISPLAY_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

export const LED_DISPLAY_FRAG = /* glsl */ `
precision highp float;
${DR_LIGHTING_PARS}

uniform sampler2D uVisual;
uniform vec2 uSizeMeters;     // physical width, height in metres
uniform vec2 uPitchCells;     // visible LED diode cells (cols, rows)
uniform float uHdrGain;       // ~2.2 - 3.6 HDR emission gain
uniform float uBlackout;
uniform float uFilterBlur;    // >0 mipmap LOD bias when DJ sweeps low-pass filter

varying vec2 vUv;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;

float hash2(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  // Mipmapped visual texture sample (+ hardware mip blur on DJ low-pass filter!)
  vec3 vis = texture2D(uVisual, vUv, uFilterBlur).rgb;

  // ── 1. PHYSICAL LED DIODE PIXEL GRID (anti-aliased via fwidth!) ──
  vec2 ledCoord = vUv * uPitchCells;
  vec2 fwLed = fwidth(ledCoord);
  float pxRate = max(fwLed.x, fwLed.y);
  // Smoothly fade diode mask to energy-preserving mean when diode < ~2.5 screen pixels
  float diodeDetail = 1.0 - smoothstep(0.18, 0.52, pxRate);

  vec2 cellF = fract(ledCoord) - 0.5;
  // Rounded-square LED diode with subtle RGB subpixel sheen
  float dBox = max(abs(cellF.x), abs(cellF.y));
  float dRad = length(cellF);
  float diodeShape = smoothstep(0.42, 0.24, mix(dBox, dRad, 0.45));
  // Subtle RGB subpixel stripe modulation when very close
  vec3 subTint = vec3(
    0.85 + 0.30 * smoothstep(0.15, 0.45, -cellF.x + 0.15),
    0.85 + 0.30 * smoothstep(0.32, 0.02, abs(cellF.x)),
    0.85 + 0.30 * smoothstep(0.15, 0.45, cellF.x + 0.15)
  );
  vec3 diodeMask = mix(vec3(0.68), diodeShape * subTint * 1.28, diodeDetail);

  // ── 2. MODULAR 0.5m x 0.5m LED CABINET TILE SEAMS & MICRO-CALIBRATION ──
  vec2 tileCoord = vUv * (uSizeMeters * 2.0); // 0.5m physical touring tiles
  vec2 fwTile = fwidth(tileCoord);
  float tileDetail = 1.0 - smoothstep(0.10, 0.42, max(fwTile.x, fwTile.y));
  vec2 tf = fract(tileCoord);
  float seamDist = min(min(tf.x, 1.0 - tf.x), min(tf.y, 1.0 - tf.y));
  // Hairline touring cabinet seams (~3mm wide, realistic ROE/Absen precision lock)
  float seamMask = mix(0.985, mix(0.56, 1.0, smoothstep(0.0, 0.007, seamDist)), tileDetail);
  // Very subtle per-cabinet luminance/temperature tolerance (+/- 2.2%)
  vec2 tileId = floor(tileCoord);
  float cal = 0.978 + 0.044 * hash2(tileId);

  // ── 3. REALISTIC DARK MATTE LED LOUVER BLACK LEVEL + CLUB LIGHTING ──
  vec3 n = normalize(vWorldNormal);
  vec3 v = normalize(cameraPosition - vWorldPos);
  vec3 surfaceAlbedo = vec3(0.014, 0.015, 0.019) * seamMask;
  vec3 litSurface = drDiffuse(vWorldPos, n) * surfaceAlbedo + drSpecular(vWorldPos, n, v, 0.36) * 0.045;

  // Combine emissive HDR LEDs + reflected room light on matte black louvers
  vec3 emitted = vis * diodeMask * seamMask * cal * uHdrGain * (1.0 - uBlackout);
  vec3 color = litSurface + emitted;

  // Apply atmospheric club haze so far back screen sits naturally in the room
  color = drApplyHaze(color, vWorldPos);
  gl_FragColor = vec4(color, 1.0);
}`;

export function createLedDisplayMaterial(
  lighting: StageLighting,
  visualTex: THREE.Texture,
  w: number,
  h: number,
  pitchCols: number,
  pitchRows: number,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: LED_DISPLAY_VERT,
    fragmentShader: LED_DISPLAY_FRAG,
    uniforms: {
      ...lighting.uniforms,
      uVisual: { value: visualTex },
      uSizeMeters: { value: new THREE.Vector2(w, h) },
      uPitchCells: { value: new THREE.Vector2(pitchCols, pitchRows) },
      uHdrGain: { value: 2.6 },
      uBlackout: { value: 0 },
      uFilterBlur: { value: 0 },
    },
  });
}

/** Build a realistic physical LED cabinet frame & rear touring rigging spine around a screen. */
export function buildScreenCabinet(
  lighting: StageLighting,
  w: number,
  h: number,
  x: number,
  y: number,
  z: number,
  faceSign: 1 | -1,
): THREE.Group {
  const g = new THREE.Group();
  const mat = lighting.patch(
    new THREE.MeshStandardMaterial({ color: 0x16181e, roughness: 0.45, metalness: 0.78 }),
    { gain: 1.05 },
  );

  // Thin dark steel bezel perimeter + rear cabinet body (recessed behind the active LED plane!)
  const depth = 0.24;
  const backZ = z - faceSign * (depth * 0.5 + 0.02);
  const body = new THREE.Mesh(new THREE.BoxGeometry(w + 0.22, h + 0.22, depth), mat);
  body.position.set(x, y, backZ);
  g.add(body);

  // Top bumper truss bar + suspension pick-up points
  const header = new THREE.Mesh(new THREE.BoxGeometry(w + 0.5, 0.22, 0.34), mat);
  header.position.set(x, y + h * 0.5 + 0.22, backZ);
  g.add(header);

  // Vertical hanging rods up to ceiling
  const rodH = Math.max(0.5, 12.5 - (y + h * 0.5 + 0.3));
  const rodGeo = new THREE.CylinderGeometry(0.022, 0.022, rodH, 5);
  for (const frac of [-0.42, -0.14, 0.14, 0.42]) {
    const rod = new THREE.Mesh(rodGeo, mat);
    rod.position.set(x + w * frac, y + h * 0.5 + 0.3 + rodH * 0.5, backZ);
    g.add(rod);
  }

  return g;
}
