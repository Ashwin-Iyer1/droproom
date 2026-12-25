/**
 * GPU POSE PASS (WebGL2 MRT)
 *
 * Computes all 26 skinning matrices (3x4 row-major affine = 3 RGBA16F outputs) for every crowd instance
 * in a single fullscreen draw of size 26 x instanceCount (~31k pixels at 1,200 people, <0.05 ms on GPU).
 * Chains three clip layers and one masked overlay, walks parent chains top-down, applies rig-independent
 * model-space additive controls (crouch, spine lean, head yaw/pitch, self-limiting arm raise, tremble),
 * and multiplies by each avatar's inverse bind matrix.
 */
import * as THREE from 'three';
import { CROWD_BONE_COUNT, CROWD_PARENTS, CROWD_ROW_FLOATS, type CrowdManifest } from '../core/crowd-format';
import { POSE_STRIDE } from './director';

const POSE_VERT = /* glsl */ `
precision highp float;
in vec3 position;
void main() {
  gl_Position = vec4(position, 1.0);
}
`;

const POSE_FRAG = /* glsl */ `
precision highp float;

uniform highp sampler2D uClips;
uniform highp sampler2D uAvatarData;
uniform highp sampler2D uInstParams;
uniform int uParents[26];
uniform int uFramesPerRow;
uniform int uInstCount;
uniform int uAvatarCount;
uniform float uTime;

layout(location = 0) out vec4 oRow0;
layout(location = 1) out vec4 oRow1;
layout(location = 2) out vec4 oRow2;

struct Mat3x4 {
  vec4 r0;
  vec4 r1;
  vec4 r2;
};

Mat3x4 mul3x4(Mat3x4 a, Mat3x4 b) {
  Mat3x4 c;
  c.r0 = a.r0.x * b.r0 + a.r0.y * b.r1 + a.r0.z * b.r2 + vec4(0.0, 0.0, 0.0, a.r0.w);
  c.r1 = a.r1.x * b.r0 + a.r1.y * b.r1 + a.r1.z * b.r2 + vec4(0.0, 0.0, 0.0, a.r1.w);
  c.r2 = a.r2.x * b.r0 + a.r2.y * b.r1 + a.r2.z * b.r2 + vec4(0.0, 0.0, 0.0, a.r2.w);
  return c;
}

mat3 quatToMat3(vec4 q) {
  float x = q.x, y = q.y, z = q.z, w = q.w;
  float x2 = x + x, y2 = y + y, z2 = z + z;
  float xx = x * x2, xy = x * y2, xz = x * z2;
  float yy = y * y2, yz = y * z2, zz = z * z2;
  float wx = w * x2, wy = w * y2, wz = w * z2;
  return mat3(
    1.0 - (yy + zz), xy + wz, xz - wy,
    xy - wz, 1.0 - (xx + zz), yz + wx,
    xz + wy, yz - wx, 1.0 - (xx + yy)
  );
}

mat3 rotX(float a) {
  float c = cos(a), s = sin(a);
  return mat3(1.0, 0.0, 0.0,  0.0, c, s,  0.0, -s, c);
}
mat3 rotY(float a) {
  float c = cos(a), s = sin(a);
  return mat3(c, 0.0, -s,  0.0, 1.0, 0.0,  s, 0.0, c);
}
mat3 rotZ(float a) {
  float c = cos(a), s = sin(a);
  return mat3(c, s, 0.0,  -s, c, 0.0,  0.0, 0.0, 1.0);
}

Mat3x4 fromRotPos(mat3 m, vec3 p) {
  // GLSL mat3 is column-major: m[col][row]
  Mat3x4 r;
  r.r0 = vec4(m[0][0], m[1][0], m[2][0], p.x);
  r.r1 = vec4(m[0][1], m[1][1], m[2][1], p.y);
  r.r2 = vec4(m[0][2], m[1][2], m[2][2], p.z);
  return r;
}

/** Pre-multiply M's 3x3 rotation by a model-space rotation R, keeping joint position M.w unchanged */
Mat3x4 applyModelRot(Mat3x4 m, mat3 r) {
  mat3 cur = mat3(
    m.r0.x, m.r1.x, m.r2.x,
    m.r0.y, m.r1.y, m.r2.y,
    m.r0.z, m.r1.z, m.r2.z
  );
  mat3 nxt = r * cur;
  return fromRotPos(nxt, vec3(m.r0.w, m.r1.w, m.r2.w));
}

vec4 fetchClip(int frame, int slot) {
  int fRow = frame / uFramesPerRow;
  int fCol = (frame - fRow * uFramesPerRow) * 27 + slot;
  return texelFetch(uClips, ivec2(fCol, fRow), 0);
}

vec4 sampleQuat(vec4 layer, int bone) {
  vec4 qa = fetchClip(int(layer.x + 0.5), bone);
  vec4 qb = fetchClip(int(layer.y + 0.5), bone);
  if (dot(qa, qb) < 0.0) qb = -qb;
  vec4 q = mix(qa, qb, layer.z);
  float len = length(q);
  return len > 1e-5 ? q / len : vec4(0.0, 0.0, 0.0, 1.0);
}

vec3 sampleRoot(vec4 layer) {
  vec3 ra = fetchClip(int(layer.x + 0.5), 26).xyz;
  vec3 rb = fetchClip(int(layer.y + 0.5), 26).xyz;
  return mix(ra, rb, layer.z);
}

float maskWeight(int mask, int b) {
  if (mask == 0) return 1.0;
  if (mask == 1) return (b >= 1 && b <= 17) ? 1.0 : 0.0;
  if (mask == 2) return (b >= 6 && b <= 17) ? 1.0 : 0.0;
  if (mask == 3) return (b >= 12 && b <= 17) ? 1.0 : 0.0;
  if (mask == 4) return (b >= 6 && b <= 11) ? 1.0 : 0.0;
  if (mask == 5) return (b == 4 || b == 5) ? 1.0 : 0.0;
  return 0.0;
}

vec4 towards(vec4 from, vec4 to, float t) {
  if (dot(from, to) < 0.0) from = -from;
  return normalize(mix(from, to, t));
}

/** newest layer over the one before over the one before that. A layer that is interrupted half way keeps its share: no pops */
vec4 blendBoneQuat(int b, vec4 l0, vec4 l1, vec4 l2, vec4 over, int mask) {
  vec4 q = sampleQuat(l0, b);
  if (l0.w < 0.999) {
    vec4 before = sampleQuat(l1, b);
    if (l1.w < 0.999) before = towards(sampleQuat(l2, b), before, l1.w);
    q = towards(before, q, l0.w);
  }
  float w = l2.w * maskWeight(mask, b);
  if (w > 0.002) q = towards(q, sampleQuat(over, b), w);
  return q;
}

vec3 blendRoot(vec4 l0, vec4 l1, vec4 l2) {
  vec3 root = sampleRoot(l0);
  if (l0.w < 0.999) {
    vec3 before = sampleRoot(l1);
    if (l1.w < 0.999) before = mix(sampleRoot(l2), before, l1.w);
    root = mix(before, root, l0.w);
  }
  return root;
}

void main() {
  int boneIdx = clamp(int(gl_FragCoord.x), 0, 25);
  int instIdx = clamp(int(gl_FragCoord.y), 0, uInstCount - 1);

  vec4 p0 = texelFetch(uInstParams, ivec2(0, instIdx), 0);
  vec4 p1 = texelFetch(uInstParams, ivec2(1, instIdx), 0);
  vec4 p2 = texelFetch(uInstParams, ivec2(2, instIdx), 0);
  vec4 p3 = texelFetch(uInstParams, ivec2(3, instIdx), 0);
  vec4 p4 = texelFetch(uInstParams, ivec2(4, instIdx), 0);
  vec4 p5 = texelFetch(uInstParams, ivec2(5, instIdx), 0);
  vec4 p6 = texelFetch(uInstParams, ivec2(6, instIdx), 0);

  // p0..p2: clip layers (frame A, frame B, fraction, weight), p3: overlay with its mask, its weight is in p2.w
  int mask = int(p3.w + 0.5);
  int avatarIdx = clamp(int(p4.x + 0.5), 0, uAvatarCount - 1);
  float crouch = p4.y;
  float spinePitch = p4.z;
  float spineRoll = p4.w;
  float headYaw = p5.x;
  float headPitch = p5.y;
  float armRaise = p5.z;
  float tremble = p5.w;
  float lift = p6.x;
  float beatPulse = p6.y;
  float spineYaw = p6.z;

  // Walk parent chain up to pelvis (0), then evaluate top-down
  int chain[12];
  int len = 0;
  int cur = boneIdx;
  for (int s = 0; s < 12; s++) {
    chain[len++] = cur;
    if (cur <= 0) break;
    cur = uParents[cur];
  }

  Mat3x4 M;
  M.r0 = vec4(1.0, 0.0, 0.0, 0.0);
  M.r1 = vec4(0.0, 1.0, 0.0, 0.0);
  M.r2 = vec4(0.0, 0.0, 1.0, 0.0);

  float jitter = sin(uTime * 34.0 + float(instIdx) * 2.17) * tremble;

  for (int k = len - 1; k >= 0; k--) {
    int b = chain[k];
    vec4 q = blendBoneQuat(b, p0, p1, p2, p3, mask);
    vec4 offData = texelFetch(uAvatarData, ivec2(b, avatarIdx), 0);

    vec3 localPos;
    if (b == 0) {
      vec3 root = blendRoot(p0, p1, p2);
      float hipH = offData.w;
      localPos = root * hipH;
      // Only add crouch pelvis drop if the clip itself hasn't already dropped low
      float alreadyCrouched = smoothstep(0.92, 0.72, root.y);
      float effCrouch = crouch * (1.0 - alreadyCrouched * 0.85);
      localPos.y = max(hipH * 0.45, localPos.y - effCrouch * 0.24 * hipH + lift - beatPulse * 0.022);
      localPos.x += jitter * 0.011;
      M = fromRotPos(quatToMat3(q), localPos);
    } else {
      Mat3x4 L = fromRotPos(quatToMat3(q), offData.xyz);
      M = mul3x4(M, L);
    }

    // Rig-independent model-space additive controls applied cleanly at each joint pivot
    if (b == 1) {
      float rx = spinePitch * 0.45 + crouch * 0.14;
      float rz = spineRoll * 0.45;
      M = applyModelRot(M, rotY(spineYaw * 0.4) * rotZ(rz) * rotX(rx));
    } else if (b == 2) {
      float rx = spinePitch * 0.35 + crouch * 0.10;
      float rz = spineRoll * 0.55;
      M = applyModelRot(M, rotY(spineYaw * 0.6) * rotZ(rz) * rotX(rx));
    } else if (b == 3) {
      float rx = spinePitch * 0.20;
      float ry = jitter * 0.055;
      if (abs(rx) + abs(ry) > 1e-4) M = applyModelRot(M, rotY(ry) * rotX(rx));
    } else if (b == 4) {
      float rx = headPitch * 0.35;
      float ry = headYaw * 0.35;
      if (abs(rx) + abs(ry) > 1e-4) M = applyModelRot(M, rotY(ry) * rotX(rx));
    } else if (b == 5) {
      float rx = headPitch * 0.65;
      float ry = headYaw * 0.65;
      if (abs(rx) + abs(ry) > 1e-4) M = applyModelRot(M, rotY(ry) * rotX(rx));
    } else if (b == 7 || b == 13) {
      // Self-limiting arm raise: check actual animated humerus direction so already-raised arms never hyper-extend
      if (armRaise > 0.01) {
        int childBone = (b == 7) ? 8 : 14;
        vec3 childOff = texelFetch(uAvatarData, ivec2(childBone, avatarIdx), 0).xyz;
        vec3 armDir = vec3(dot(M.r0.xyz, childOff), dot(M.r1.xyz, childOff), dot(M.r2.xyz, childOff));
        float armLen = max(length(armDir), 1e-4);
        float alreadyUp = smoothstep(-0.15, 0.55, armDir.y / armLen);
        float effRaise = armRaise * (1.0 - alreadyUp);
        if (effRaise > 0.005) {
          float side = (b == 7) ? 1.0 : -1.0;
          M = applyModelRot(M, rotX(-effRaise * 1.15) * rotZ(side * effRaise * 0.22));
        }
      }
    } else if (b == 18 || b == 22) {
      if (crouch > 0.01) {
        int childBone = (b == 18) ? 19 : 23;
        vec3 childOff = texelFetch(uAvatarData, ivec2(childBone, avatarIdx), 0).xyz;
        vec3 legDir = vec3(dot(M.r0.xyz, childOff), dot(M.r1.xyz, childOff), dot(M.r2.xyz, childOff));
        float legLen = max(length(legDir), 1e-4);
        float alreadyBent = smoothstep(0.15, 0.62, legDir.z / legLen);
        float effC = crouch * (1.0 - alreadyBent);
        if (effC > 0.005) M = applyModelRot(M, rotX(-effC * 0.58));
      }
    } else if (b == 19 || b == 23) {
      if (crouch > 0.01) {
        int childBone = (b == 19) ? 20 : 24;
        vec3 childOff = texelFetch(uAvatarData, ivec2(childBone, avatarIdx), 0).xyz;
        vec3 shinDir = vec3(dot(M.r0.xyz, childOff), dot(M.r1.xyz, childOff), dot(M.r2.xyz, childOff));
        float shinLen = max(length(shinDir), 1e-4);
        float alreadyBent = smoothstep(-0.15, -0.58, shinDir.z / shinLen);
        float effC = crouch * (1.0 - alreadyBent);
        if (effC > 0.005) M = applyModelRot(M, rotX(effC * 1.10));
      }
    } else if (b == 20 || b == 24) {
      if (crouch > 0.01) {
        M = applyModelRot(M, rotX(-crouch * 0.25));
      }
    }
  }

  // Multiply by avatar's model-space inverse bind matrix
  int ibBase = 26 + boneIdx * 3;
  Mat3x4 invBind;
  invBind.r0 = texelFetch(uAvatarData, ivec2(ibBase + 0, avatarIdx), 0);
  invBind.r1 = texelFetch(uAvatarData, ivec2(ibBase + 1, avatarIdx), 0);
  invBind.r2 = texelFetch(uAvatarData, ivec2(ibBase + 2, avatarIdx), 0);
  Mat3x4 skin = mul3x4(M, invBind);

  oRow0 = skin.r0;
  oRow1 = skin.r1;
  oRow2 = skin.r2;
}
`;

export class PosePass {
  private readonly target: THREE.WebGLRenderTarget;
  private readonly clipsTex: THREE.DataTexture;
  private readonly avatarTex: THREE.DataTexture;
  private readonly instTex: THREE.DataTexture;
  private readonly material: THREE.RawShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  readonly maxInstances: number;

  constructor(manifest: CrowdManifest, clipsData: Float32Array, poseParams: Float32Array<ArrayBuffer>) {
    this.maxInstances = poseParams.length / POSE_STRIDE;

    // 1. Pack clips.bin into a 2D RGBA32F texture (27 texels per frame, wrapped across rows if > 4096 frames)
    const totalFrames = Math.max(1, manifest.totalFrames);
    const framesPerRow = Math.max(1, Math.ceil(totalFrames / 4096));
    const clipTexW = 27 * framesPerRow;
    const clipTexH = Math.ceil(totalFrames / framesPerRow);
    const clipPadded = new Float32Array(clipTexW * clipTexH * 4);
    const copyLen = Math.min(clipsData.length, totalFrames * CROWD_ROW_FLOATS);
    clipPadded.set(clipsData.subarray(0, copyLen));

    this.clipsTex = new THREE.DataTexture(clipPadded, clipTexW, clipTexH, THREE.RGBAFormat, THREE.FloatType);
    this.clipsTex.minFilter = THREE.NearestFilter;
    this.clipsTex.magFilter = THREE.NearestFilter;
    this.clipsTex.generateMipmaps = false;
    this.clipsTex.needsUpdate = true;

    // 2. Pack avatar offsets (0..25, w=hipHeight on 0) + inverseBind (26..103) into RGBA32F (104 x numAvatars)
    const numAvatars = manifest.avatars.length;
    const avatarFloats = new Float32Array(104 * numAvatars * 4);
    for (let a = 0; a < numAvatars; a++) {
      const av = manifest.avatars[a];
      const rowOff = a * 104 * 4;
      for (let b = 0; b < CROWD_BONE_COUNT; b++) {
        const o = rowOff + b * 4;
        avatarFloats[o + 0] = av.offsets[b * 3 + 0] ?? 0;
        avatarFloats[o + 1] = av.offsets[b * 3 + 1] ?? 0;
        avatarFloats[o + 2] = av.offsets[b * 3 + 2] ?? 0;
        avatarFloats[o + 3] = b === 0 ? (av.hipHeight > 0.2 ? av.hipHeight : 0.92) : 0;
      }
      for (let b = 0; b < CROWD_BONE_COUNT; b++) {
        const dst = rowOff + (26 + b * 3) * 4;
        const src = b * 12;
        for (let k = 0; k < 12; k++) avatarFloats[dst + k] = av.inverseBind[src + k] ?? (k % 5 === 0 ? 1 : 0);
      }
    }
    this.avatarTex = new THREE.DataTexture(avatarFloats, 104, numAvatars, THREE.RGBAFormat, THREE.FloatType);
    this.avatarTex.minFilter = THREE.NearestFilter;
    this.avatarTex.magFilter = THREE.NearestFilter;
    this.avatarTex.generateMipmaps = false;
    this.avatarTex.needsUpdate = true;

    // 3. Per-instance parameter texture (RGBA32F). It reads the director's array directly, nothing is copied
    this.instTex = new THREE.DataTexture(poseParams, POSE_STRIDE / 4, this.maxInstances, THREE.RGBAFormat, THREE.FloatType);
    this.instTex.minFilter = THREE.NearestFilter;
    this.instTex.magFilter = THREE.NearestFilter;
    this.instTex.generateMipmaps = false;
    this.instTex.needsUpdate = true;

    // 4. MRT output render target: 26 x maxInstances x 3 RGBA16F rows
    this.target = new THREE.WebGLRenderTarget(CROWD_BONE_COUNT, this.maxInstances, {
      count: 3,
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
    });

    const parents = manifest.parents && manifest.parents.length === CROWD_BONE_COUNT ? [...manifest.parents] : [...CROWD_PARENTS];
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: POSE_VERT,
      fragmentShader: POSE_FRAG,
      uniforms: {
        uClips: { value: this.clipsTex },
        uAvatarData: { value: this.avatarTex },
        uInstParams: { value: this.instTex },
        uParents: { value: parents },
        uFramesPerRow: { value: framesPerRow },
        uInstCount: { value: this.maxInstances },
        uAvatarCount: { value: numAvatars },
        uTime: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
    });

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
  }

  get row0Texture(): THREE.Texture { return this.target.textures[0]; }
  get row1Texture(): THREE.Texture { return this.target.textures[1]; }
  get row2Texture(): THREE.Texture { return this.target.textures[2]; }

  /** Upload the pose parameters and bake all skinning matrices on the GPU */
  render(renderer: THREE.WebGLRenderer, time: number): void {
    this.instTex.needsUpdate = true;
    this.material.uniforms.uTime.value = time;

    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(prevTarget);
  }

  dispose(): void {
    this.target.dispose();
    this.clipsTex.dispose();
    this.avatarTex.dispose();
    this.instTex.dispose();
    this.material.dispose();
    this.geometry.dispose();
  }
}
