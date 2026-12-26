/* =====================================================================
   GRAPHICS EXTRAS: PBR roughness maps, metal reflections, instanced props,
   light shafts, puddle reflections, color grading.
   Quality tiers: 0 = low (none of the post effects), 1 = medium, 2 = high.
   ===================================================================== */
import * as THREE from 'three';
import { Reflector } from 'three/examples/jsm/objects/Reflector.js';
import { makeRng } from '../../shared/rng.js';

const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

/* ---------- PBR: roughness from the colour map ----------
   Stains, damp and grime are darker than clean surface, and damp spots are smoother, so
   darker-than-base pixels get lower roughness. `rows` paints fixed bands (e.g. a gloss baseboard). */
export function roughnessFrom(colorCanvas, { base = 0.88, wet = 0.45, lumBase = null, k = 2.2, rows = [] } = {}) {
  const w = colorCanvas.width, h = colorCanvas.height, src = colorCanvas.getContext('2d').getImageData(0, 0, w, h).data;
  if (lumBase == null) { let t = 0; for (let i = 0; i < src.length; i += 4) t += 0.2126 * src[i] + 0.7152 * src[i + 1] + 0.0722 * src[i + 2]; lumBase = t / (src.length / 4) / 255; }   // the surface's own average = 'clean'
  const out = mk(w, h), og = out.getContext('2d'), id = og.createImageData(w, h), d = id.data;
  for (let y = 0; y < h; y++) {
    const band = rows.find(r => y >= r.y0 && y < r.y1);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, lum = (0.2126 * src[i] + 0.7152 * src[i + 1] + 0.0722 * src[i + 2]) / 255;
      let r = band ? band.r : base - Math.max(0, lumBase - lum) * k * (base - wet);
      r = Math.max(wet, Math.min(1, r + (Math.random() - 0.5) * 0.06));
      d[i] = d[i + 1] = d[i + 2] = r * 255; d[i + 3] = 255;
    }
  }
  og.putImageData(id, 0, 0);
  const t = new THREE.CanvasTexture(out); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; return t;
}

/* ---------- a small baked "backrooms" environment for metal and glass to reflect ---------- */
let ENV = null;
export function envMap(renderer) {
  if (ENV) return ENV;
  const s = new THREE.Scene();
  const room = new THREE.Mesh(new THREE.BoxGeometry(10, 3, 10), new THREE.MeshBasicMaterial({ color: 0x5a4a1e, side: THREE.BackSide }));
  room.position.y = 1.5; s.add(room);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshBasicMaterial({ color: 0x2e2410 })); floor.rotation.x = -Math.PI / 2; floor.position.y = 0.01; s.add(floor);
  const pm = new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 3.8, 3.2) });
  for (const [x, z] of [[-2.5, -2.5], [2.5, -2.5], [-2.5, 2.5], [2.5, 2.5], [0, 0]]) { const p = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.6), pm); p.rotation.x = Math.PI / 2; p.position.set(x, 2.98, z); s.add(p); }
  const gen = new THREE.PMREMGenerator(renderer);
  ENV = gen.fromScene(s, 0.03).texture; gen.dispose();
  return ENV;
}

/* ---------- procedural instancing: outlets, ceiling vents, papers, trash ----------
   Placed from the map seed so every player sees the same props. Purely cosmetic: nothing here collides. */
function grateTex() {
  const c = mk(128, 128), g = c.getContext('2d');
  g.fillStyle = '#9a968a'; g.fillRect(0, 0, 128, 128);
  g.fillStyle = '#1a1712'; for (let i = 10; i < 118; i += 9) g.fillRect(10, i, 108, 5);
  g.strokeStyle = '#6d695e'; g.lineWidth = 6; g.strokeRect(3, 3, 122, 122);
  for (let i = 0; i < 40; i++) { g.fillStyle = `rgba(60,45,15,${Math.random() * 0.25})`; g.beginPath(); g.arc(Math.random() * 128, Math.random() * 128, 4 + Math.random() * 14, 0, 6.3); g.fill(); }
  const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; t.anisotropy = 4; return t;
}
function paperTex() {
  const c = mk(128, 176), g = c.getContext('2d');
  g.fillStyle = '#d8d2bd'; g.fillRect(0, 0, 128, 176);
  g.fillStyle = 'rgba(70,70,80,.5)'; for (let y = 22; y < 160; y += 9) g.fillRect(14, y, 70 + Math.random() * 30, 2);
  for (let i = 0; i < 6; i++) { const gr = g.createRadialGradient(Math.random() * 128, Math.random() * 176, 0, Math.random() * 128, Math.random() * 176, 40 + Math.random() * 40); gr.addColorStop(0, 'rgba(120,95,40,.35)'); gr.addColorStop(1, 'rgba(120,95,40,0)'); g.fillStyle = gr; g.fillRect(0, 0, 128, 176); }
  const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; t.anisotropy = 4; return t;
}
let GRATE = null, PAPER = null;
export function makeProps(map, H, T, wallSlots, avoid = []) {
  const r = makeRng(String(map.seed) + '#props'), { N, S } = map, W = N * S, group = new THREE.Group();
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0);
  const far = (x, z, d) => avoid.every(a => (a.x - x) ** 2 + (a.z - z) ** 2 > d * d);
  const lightCells = new Set(map.lights.map(L => Math.floor(L.x / S) + Math.floor(L.z / S) * N));
  // wall outlets + light switches: ride on their wall slot (the WRONG WAY anomaly sinks walls)
  const outlets = [], plate = new THREE.BoxGeometry(0.075, 0.115, 0.012);
  for (const s of Object.values(wallSlots)) {
    if (!s.on || r() > 0.22) continue;
    const edge = s.gx === 0 || s.gy === 0 || (s.k === 'h' && s.gy === N) || (s.k === 'v' && s.gx === N);
    const side = edge ? (s.k === 'h' ? (s.gy === 0 ? 1 : -1) : (s.gx === 0 ? 1 : -1)) : (r() < 0.5 ? 1 : -1);
    const along = (r() - 0.5) * S * 0.7, sw = r() < 0.25;   // a quarter are light switches, up high
    const x = s.r ? s.x + side * (T / 2 + 0.006) : s.x + along, z = s.r ? s.z + along : s.z + side * (T / 2 + 0.006);
    if (!far(x, z, 1.4)) continue;
    outlets.push({ s, x, y: sw ? 1.25 : 0.3, z, ry: s.r ? Math.PI / 2 : 0 });
  }
  if (outlets.length) {
    const om = new THREE.MeshStandardMaterial({ color: 0xd9d2bc, roughness: 0.45, metalness: 0 });
    const im = new THREE.InstancedMesh(plate, om, outlets.length);
    outlets.forEach((o, k) => { o.im = im; o.k = k; (o.s.props || (o.s.props = [])).push(o); placeProp(o); });
    group.add(im);
  }
  // ceiling air vents (not on light tiles)
  const vents = [];
  for (let c = 0; c < N * N; c++) if (!lightCells.has(c) && r() < 0.16) vents.push(c);
  if (vents.length) {
    if (!GRATE) GRATE = grateTex();
    const g = new THREE.PlaneGeometry(0.6, 0.6); g.rotateX(Math.PI / 2);
    const im = new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial({ map: GRATE, roughness: 0.55, metalness: 0.6 }), vents.length);
    vents.forEach((c, k) => { p.set((c % N + 0.3 + r() * 0.4) * S, H - 0.006, (((c / N) | 0) + 0.3 + r() * 0.4) * S); m.compose(p, q.identity(), sc.set(1, 1, 1)); im.setMatrixAt(k, m); });
    im.userData.metal = true; group.add(im);
  }
  // loose papers on the carpet
  const papers = [];
  for (let c = 0; c < N * N; c++) if (r() < 0.14) { const n = 1 + Math.floor(r() * 3); for (let i = 0; i < n; i++) papers.push([(c % N + 0.15 + r() * 0.7) * S, (((c / N) | 0) + 0.15 + r() * 0.7) * S, r() * 6.28, 0.9 + r() * 0.2]); }
  if (papers.length) {
    if (!PAPER) PAPER = paperTex();
    const g = new THREE.PlaneGeometry(0.21, 0.29); g.rotateX(-Math.PI / 2);
    const im = new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial({ map: PAPER, roughness: 0.95, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }), papers.length);
    papers.forEach(([x, z, a, s], k) => { p.set(x, 0.009 + k * 0.00002, z); q.setFromAxisAngle(up, a); m.compose(p, q, sc.set(s, 1, s)); im.setMatrixAt(k, m); });
    group.add(im);
  }
  // crumpled cans / trash near walls
  const trash = [];
  for (let c = 0; c < N * N; c++) if (r() < 0.06) trash.push([(c % N + 0.12 + r() * 0.76) * S, (((c / N) | 0) + 0.12 + r() * 0.76) * S, r() * 6.28, r()]);
  if (trash.length) {
    const g = new THREE.CylinderGeometry(0.033, 0.033, 0.12, 10); g.rotateZ(Math.PI / 2); g.translate(0, 0.033, 0);
    const im = new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial({ color: 0x8a2a1e, roughness: 0.35, metalness: 0.75 }), trash.length);
    trash.forEach(([x, z, a, t], k) => { p.set(x, 0, z); q.setFromAxisAngle(up, a); m.compose(p, q, sc.set(1, 0.7 + t * 0.4, 1)); im.setMatrixAt(k, m); });
    im.userData.metal = true; group.add(im);
  }
  return group;
}
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
/** an outlet follows its wall: hidden once the wall starts sinking */
export function placeProp(o) {
  const vis = o.s.h > 0.97;
  _p.set(o.x, o.y, o.z); _q.setFromAxisAngle(_up, o.ry); _s.setScalar(vis ? 1 : 1e-4);
  o.im.setMatrixAt(o.k, _m.compose(_p, _q, _s)); o.im.instanceMatrix.needsUpdate = true;
}

/* ---------- volumetric light: a soft shaft under every fluorescent panel ----------
   One instanced draw. Per-instance brightness lives in instanceColor.r and follows the panel's flicker. */
const SHAFT_VS = `
varying vec2 vUv; varying float vB; varying float vDepth; varying float vFacing;
void main(){
  vUv=uv; vB=1.0;
  #ifdef USE_INSTANCING_COLOR
  vB=instanceColor.r;
  #endif
  vec4 wp=modelMatrix*instanceMatrix*vec4(position,1.0); vec4 mv=viewMatrix*wp; vDepth=-mv.z;
  vec3 n=normalize(mat3(viewMatrix)*mat3(modelMatrix)*mat3(instanceMatrix)*normal);
  vFacing=abs(dot(n,normalize(-mv.xyz)));
  gl_Position=projectionMatrix*mv;
}`;
const SHAFT_FS = `
uniform vec3 color; uniform float strength; uniform float fogFar; uniform float time;
varying vec2 vUv; varying float vB; varying float vDepth; varying float vFacing;
void main(){
  float a=strength*vB;
  a*=pow(vUv.y,1.7);                                  // strong at the panel, gone at the floor
  a*=pow(sin(3.14159*vUv.x),1.4);                     // soft side edges
  a*=0.25+0.75*vFacing*vFacing;                       // thin where you look along the surface
  a*=1.0-smoothstep(fogFar*0.3,fogFar*0.85,vDepth);   // fades into the fog
  a*=smoothstep(0.25,1.6,vDepth);                     // no wall of light when you stand inside one
  a*=0.85+0.15*sin(time*1.7+vUv.y*9.0+vUv.x*5.0);     // slow drift, like dust moving through it
  gl_FragColor=vec4(color*a,1.0);
}`;
export function makeShafts(map, H, fogFar) {
  const n = map.lights.length; if (!n) return null;
  // a 4-sided open frustum: panel-sized at the top, wider at the floor. uv.x runs across each side, uv.y bottom(0)->top(1)
  const tw = 0.57, td = 0.27, bw = 1.45, bd = 1.1, y1 = H - 0.075, pos = [], uv = [], idx = [];
  const top = [[-tw, -td], [tw, -td], [tw, td], [-tw, td]], bot = [[-bw, -bd], [bw, -bd], [bw, bd], [-bw, bd]];
  for (let s = 0; s < 4; s++) {
    const a = s, b = (s + 1) % 4, v0 = pos.length / 3;
    pos.push(bot[a][0], 0, bot[a][1], bot[b][0], 0, bot[b][1], top[b][0], y1, top[b][1], top[a][0], y1, top[a][1]);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1); idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx); g.computeVertexNormals();
  const mat = new THREE.ShaderMaterial({ uniforms: { color: { value: new THREE.Color(0.55, 0.5, 0.36) }, strength: { value: 0.5 }, fogFar: { value: fogFar }, time: { value: 0 } },
    vertexShader: SHAFT_VS, fragmentShader: SHAFT_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
  const im = new THREE.InstancedMesh(g, mat, n), m = new THREE.Matrix4(), c = new THREE.Color();
  map.lights.forEach((L, k) => { m.makeTranslation(L.x, 0, L.z); im.setMatrixAt(k, m); im.setColorAt(k, c.setRGB(L.state === 'dead' ? 0 : 1, 0, 0)); });
  im.frustumCulled = false; im.renderOrder = 2;
  return im;
}

/* ---------- planar reflections in the wet patches ----------
   One Reflector over the whole floor, masked to the puddles and drawn only when one is near. */
const REFL_SHADER = {
  uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, tMask: { value: null }, fogFar: { value: 20 }, time: { value: 0 }, strength: { value: 0.55 } },
  vertexShader: `uniform mat4 textureMatrix; varying vec4 vRefl; varying vec2 vUv; varying float vDepth;
    void main(){ vUv=uv; vRefl=textureMatrix*vec4(position,1.0); vec4 mv=modelViewMatrix*vec4(position,1.0); vDepth=-mv.z; gl_Position=projectionMatrix*mv; }`,
  fragmentShader: `uniform vec3 color; uniform sampler2D tDiffuse; uniform sampler2D tMask; uniform float fogFar; uniform float time; uniform float strength;
    varying vec4 vRefl; varying vec2 vUv; varying float vDepth;
    void main(){
      float m=texture2D(tMask,vUv).r; if(m<0.02) discard;
      vec2 rip=vec2(sin(vUv.y*900.0+time*1.3),cos(vUv.x*820.0+time*1.1))*0.0025;   // faint ripples
      vec4 r=texture2DProj(tDiffuse,vRefl+vec4(rip*vRefl.w,0.0,0.0));
      float a=m*strength*(1.0-smoothstep(fogFar*0.35,fogFar*0.9,vDepth));
      gl_FragColor=vec4(r.rgb*color,a);
    }`,
};
export function makePuddleReflector(map, fogFar) {
  if (!map.wet || !map.wet.size) return null;
  const { N, S } = map, W = N * S, ppm = 6, px = Math.min(1024, Math.round(W * ppm)), k = px / W, c = mk(px, px), g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, px, px);
  const pts = [];
  for (const cell of map.wet) {
    const x = (cell % N + 0.5) * S, z = (((cell / N) | 0) + 0.5) * S, rad = S * 0.62 * k; pts.push({ x, z });
    const gr = g.createRadialGradient(x * k, z * k, rad * 0.15, x * k, z * k, rad); gr.addColorStop(0, '#fff'); gr.addColorStop(0.55, '#aaa'); gr.addColorStop(1, '#000');
    g.fillStyle = gr; g.globalCompositeOperation = 'lighter'; g.fillRect(x * k - rad, z * k - rad, rad * 2, rad * 2); g.globalCompositeOperation = 'source-over';
  }
  const mask = new THREE.CanvasTexture(c); mask.flipY = false;
  const geo = new THREE.PlaneGeometry(W, W);
  const refl = new Reflector(geo, { color: new THREE.Color(0.62, 0.56, 0.42), textureWidth: Math.round(innerWidth * 0.5), textureHeight: Math.round(innerHeight * 0.5), clipBias: 0.003, shader: REFL_SHADER });
  refl.material.uniforms.tMask.value = mask; refl.material.uniforms.fogFar.value = fogFar;
  refl.material.transparent = true; refl.material.depthWrite = false;
  refl.rotation.x = -Math.PI / 2; refl.position.set(W / 2, 0.0075, W / 2); refl.renderOrder = 1;
  refl.userData.pts = pts;
  return refl;
}
/** only pay for the extra render pass when a puddle is close enough to see */
export function updateReflector(refl, cam, dt, darkK) {
  if (!refl) return;
  let near = false; for (const p of refl.userData.pts) if ((p.x - cam.x) ** 2 + (p.z - cam.z) ** 2 < 196) { near = true; break; }
  refl.visible = near;
  const u = refl.material.uniforms; u.time.value += dt; u.strength.value = 0.55 * (1 - 0.7 * (darkK || 0));
}

/* ---------- color grading (runs inside the final post pass, after tone mapping) ----------
   Survivors: sickly olive shadows, warm fluorescent highlights. The Entity: cold, drained, red-pushed. */
export const GRADE_GLSL = `
uniform float role;
vec3 grade(vec3 c){
  float L=dot(c,vec3(0.2126,0.7152,0.0722));
  vec3 lift=mix(vec3(0.010,0.012,0.000),vec3(0.018,0.004,0.004),role);
  vec3 gain=mix(vec3(1.05,1.00,0.84),vec3(1.06,0.90,0.88),role);
  c=c*gain+lift*(1.0-c);
  vec3 shadowT=mix(vec3(0.90,1.00,0.80),vec3(0.86,0.90,1.00),role);
  vec3 highT=mix(vec3(1.06,1.00,0.86),vec3(1.10,0.92,0.86),role);
  c*=mix(shadowT,highT,smoothstep(0.08,0.65,L));
  c=mix(c,c*c*(3.0-2.0*c),0.32);                     // filmic S-curve
  L=dot(c,vec3(0.2126,0.7152,0.0722));
  c=mix(vec3(L),c,mix(0.92,0.62,role));               // saturation
  return clamp(c,0.0,1.0);
}`;
