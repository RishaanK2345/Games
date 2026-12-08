// The round itself: bots, movement checks, attacks, vents, sanity, blackouts,
// mimic, timer and the win check. Pure game logic, no graphics or sound.
// Offline, the browser runs this. Online, the server runs this exact file.
//
// It never plays a sound or touches the screen. Anything the players should
// see or hear is pushed to round.events (e.g. {t:'attack',type:'bite'}) and
// the client turns those into sound, animation and HUD messages.

import { CONFIG, resetConfig } from './config.js';
import { makeRng, clamp, dist2 } from './rng.js';
import { generateMap, bfs, pathFrom } from './mapgen.js';
import { MAP, setWorld, BOXES, cellOf, pointBlocked, collide, los } from './physics.js';
import { pickAnomaly } from './anomalies.js';

export const ENTITY_ID = 100;   // survivors are 0..4
let G = null;                    // the round being simulated right now

/** Point the sim (and collision) at a round before stepping it. Several rooms can share one server. */
export function bindRound(W) {
  G = W;
  if (W) { Object.assign(CONFIG, W.config); setWorld(W.map, W.boxes); }
}
function emit(e) { G.events.push(e); }

export const fmt = t => { t = Math.max(0, Math.ceil(t)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
export const angDiff = (a, b) => { let d = b - a; while (d > Math.PI) d -= Math.PI * 2; while (d < -Math.PI) d += Math.PI * 2; return d; };
export function turnToward(a, target, amt) { const d = angDiff(a.yaw, target); a.yaw += clamp(d, -amt, amt); }
export const speedOf = mode => mode === 'sprint' ? CONFIG.sprintSpeed : mode === 'walk' ? CONFIG.walkSpeed : mode === 'crouch' ? CONFIG.crouchSpeed : 0;

/* =====================================================================
   SETUP
   ===================================================================== */
export function newAgent(o) {
  return Object.assign({ pos: { x: 0, z: 0 }, yaw: 0, pitch: 0, radius: 0.35, alive: true, stamina: 1, exhausted: false, sanity: 0, inVent: null, ventCD: 0,
    mode: 'idle', moving: false, crouching: false, lean: 0, leanOff: 0, stepPhase: 0, stepT: 0, path: [], think: 0, state: 'wander', fleeT: 0, stuckT: 0,
    lastPos: { x: 0, z: 0 }, human: false, pid: null, input: null, actions: [], budget: 0 }, o);
}

/** Which roster slot plays the Entity: the host's choice, or random from the room seed. */
export function pickEntity(seed, rosterLen, choice, avoid = -1) {
  if (choice != null && choice >= 0 && choice < rosterLen) return choice;
  let k = Math.floor(makeRng(seed + '#roles')() * rosterLen);
  if (k === avoid && rosterLen > 1) k = (k + 1 + Math.floor(makeRng(seed + '#reroll')() * (rosterLen - 1))) % rosterLen;   // not the same one twice in a row
  return k;
}
/** each round in a room gets its own seed: new map, anomaly and Entity, still identical for everyone in the room */
export const roundSeed = (code, round) => round > 1 ? `${code}-${round}` : String(code);

function placeVents(map, rnd) {
  const { N, S, h, v } = map, T = CONFIG.wallThick, cand = [];
  for (let y = 0; y <= N; y++) for (let x = 0; x < N; x++) if (h[y][x]) { if (y > 0) cand.push({ px: (x + 0.5) * S, pz: y * S, nx: 0, nz: -1 }); if (y < N) cand.push({ px: (x + 0.5) * S, pz: y * S, nx: 0, nz: 1 }); }
  for (let y = 0; y < N; y++) for (let x = 0; x <= N; x++) if (v[y][x]) { if (x > 0) cand.push({ px: x * S, pz: (y + 0.5) * S, nx: -1, nz: 0 }); if (x < N) cand.push({ px: x * S, pz: (y + 0.5) * S, nx: 1, nz: 0 }); }
  const want = Math.max(3, Math.round(N * N * CONFIG.ventDensity)), vents = [];
  while (vents.length < want && cand.length) {
    const c = cand.splice(Math.floor(rnd() * cand.length), 1)[0];
    if (vents.some(o => Math.hypot(o.px - c.px, o.pz - c.pz) < S * 3)) continue;     // spread them out
    const vent = { ...c, id: vents.length, occupant: null, broken: false, ejectT: 0 };
    vent.face = { x: c.px + c.nx * (T / 2 + 0.15), z: c.pz + c.nz * (T / 2 + 0.15) };
    vent.front = { x: c.px + c.nx * (T / 2 + 0.5), z: c.pz + c.nz * (T / 2 + 0.5) };
    vent.cam = { x: c.px - c.nx * 0.02, z: c.pz - c.nz * 0.02 };
    vent.yawOut = Math.atan2(-c.nx, -c.nz);
    vents.push(vent);
  }
  return vents;
}

/**
 * Build a round. Everyone who builds it from the same options gets the exact
 * same map, vents and spawn points, so online only the options are sent.
 *   o = { seed, size, anomalies, roster:[{name, human, pid}], entity: roster index or -1 for nobody }
 * Survivors are the roster minus the Entity, in roster order (ids 0..n-1).
 */
export function createRound(o) {
  resetConfig(o.size);
  const anomaly = pickAnomaly(o.seed, o.anomalies == null ? true : o.anomalies); if (anomaly.apply) anomaly.apply(CONFIG);
  const map = generateMap(o.seed); setWorld(map);
  const rnd = map.rnd, N = map.N, S = map.S;
  const ent = o.entity, roster = o.roster;
  // spawns: survivors near a random cell, Entity at the farthest reachable cell
  // spawns: everyone at a random spot, survivors spread apart, the Entity a safe distance from all of them
  const cc = c => ({ x: (c % N + 0.5) * S, z: (((c / N) | 0) + 0.5) * S });
  const cdist = (a, b) => Math.abs(a % N - b % N) + Math.abs(((a / N) | 0) - ((b / N) | 0));
  const reach = bfs(map, Math.floor(rnd() * N), Math.floor(rnd() * N)).dist;          // only cells you can walk to
  const cells = []; for (let c = 0; c < N * N; c++) if (reach[c] >= 0) cells.push(c);
  const pick = (ok) => { for (let tries = 0; tries < 400; tries++) { const c = cells[Math.floor(rnd() * cells.length)]; if (ok(c)) return c; } return null; };
  const survRoster = roster.filter((q, i) => i !== ent), taken = [];
  for (let k = 0; k < survRoster.length; k++) {
    let c = null; for (let gap = CONFIG.spawnSpread; c == null && gap >= 0; gap--) c = pick(x => taken.every(t => cdist(t, x) >= gap));
    taken.push(c);
  }
  let far = null; for (let gap = CONFIG.spawnSafe; far == null && gap >= 0; gap--) far = pick(x => taken.every(t => cdist(t, x) >= gap));
  const survivors = [];
  for (let k = 0; k < survRoster.length; k++) {
    const q = survRoster[k], c = taken[k], p = cc(c);
    const s = newAgent({ id: k, name: q.name, human: !!q.human, pid: q.pid || null, pos: { x: p.x + (rnd() - 0.5) * 1.6, z: p.z + (rnd() - 0.5) * 1.6 }, yaw: rnd() * 6.28 });
    s.think = rnd() * 2; s.admin = !!q.admin; s.costume = 0; survivors.push(s);
  }
  const mp = cc(far), eq = ent >= 0 ? roster[ent] : null;
  const botAbility = makeRng(o.seed + '#ability')() < 0.5 ? 'dash' : 'mimic';
  const monster = newAgent({ id: ENTITY_ID, name: eq ? eq.name : 'The Entity', human: !!(eq && eq.human), pid: eq ? eq.pid || null : null, isMonster: true,
    ability: eq && eq.human ? 'dash' : botAbility, disguised: false, revealT: 0, mimicCD: 0, burstT: 0, burstCD: 0, biteCD: 0, swipeCD: 0, ripCD: 0, ripT: 0, atkLock: 0,
    visit: new Float32Array(N * N).fill(-60), pos: { ...mp }, radius: 0.4, state: 'patrol', cooldown: 0, perceiveT: 0, repathT: 0, infoT: 0, goal: null, target: null,
    sees: false, seen: [], seenT: 0, frozen: true });
  if (survivors.length) monster.yaw = Math.atan2(-(survivors[0].pos.x - mp.x), -(survivors[0].pos.z - mp.z));
  if (!eq) { monster.absent = true; monster.pos = { x: -9999, z: -9999 }; }   // AI off and nobody plays the Entity
  const vents = placeVents(map, rnd);
  const breaker = placeBreaker(map, rnd, vents, [...survivors, monster]); setWorld(map);
  for (const s of survivors) if (s.human) s.yaw = Math.atan2(-(mp.x - s.pos.x), -(mp.z - s.pos.z)) + Math.PI;   // face away from where it's coming from
  const W = { seed: o.seed, size: o.size, map, boxes: BOXES, breaker, config: JSON.parse(JSON.stringify(CONFIG)), anomaly, survivors, monster, vents,
    blackouts: [], nextBlackout: 0, boRng: makeRng(o.seed + '#blackouts'), evRng: makeRng(o.seed + '#events'),
    timeLeft: CONFIG.roundTime, elapsed: 0, over: false, winner: null, events: [] };
  W.nextBlackout = CONFIG.freezeTime + 12 + W.boRng() * 15;
  G = W;
  if (CONFIG.lastLight) {   // LAST LIGHT: every working light gets a time to die; the last goes at CONFIG.lastLightAt
    // LIGHTS OUT: every light is dead from the start (the schedule machinery stays so a timed version is one line away)
    let total = 0; for (const L of map.lights) { if (L.state !== 'dead') total++; L.state = 'dead'; L.level = 0; }
    W.lastLight = { order: [], next: 0, total: Math.max(1, total), dead: Math.max(1, total) }; W.lastDark = new Uint8Array(N * N); computeDark(W);
    for (const s of [...survivors, monster]) { s.battery = CONFIG.flashBattery; s.flashOn = false; }   // the Mimic gets one too (in place of swipe)
  }
  if (CONFIG.watcher) { W.watcher = { pos: { x: 0, z: 0 }, yaw: 0, state: 'idle', t: 0, path: [], radius: 0.3, victim: -1, rng: makeRng(o.seed + '#watcher'), cells, repathT: 0 }; placeWatcher(W.watcher); }
  return W;
}
/** Adds a survivor to a round already in progress (an admin joining mid-round). The server picks the spot
    (o.pos missing): somewhere reachable, far from the Entity and out of everyone's sight; clients get the same
    o back (with pos) and add the identical survivor. */
export function addSurvivor(W, o) {
  bindRound(W);
  if (W.survivors.some(s => s.id === o.id)) return W.survivors.find(s => s.id === o.id);
  const id = o.id != null ? o.id : W.survivors.reduce((m, s) => Math.max(m, s.id), -1) + 1;
  let pos = o.pos, yaw = o.yaw;
  if (!pos) {
    const N = W.map.N, S = W.map.S, m = W.monster, [mx, my] = cellOf(m.pos), reach = bfs(W.map, mx, my).dist, others = [m, ...W.survivors.filter(s => s.alive)];
    let best = null, bestScore = -1;
    for (let c = 0; c < N * N; c++) { if (reach[c] < 0) continue;
      const p = { x: (c % N + 0.5) * S, z: (((c / N) | 0) + 0.5) * S };
      const seen = others.some(a => dist2(a.pos, p) < 22 && los(a.pos.x, a.pos.z, p.x, p.z, 0.1));
      const score = Math.min(reach[c], 14) + (seen ? 0 : 20) + Math.random();   // far from the Entity, unseen
      if (score > bestScore) { bestScore = score; best = p; } }
    pos = best || { ...W.survivors[0].pos }; yaw = Math.atan2(-(m.pos.x - pos.x), -(m.pos.z - pos.z)) + Math.PI;
  }
  const s = newAgent({ id, name: o.name || 'ADMIN', human: true, pid: o.pid || null, pos: { x: pos.x, z: pos.z }, yaw: yaw || 0 });
  s.think = 0; s.admin = !!o.admin; s.costume = 0;
  if (W.lastLight) { s.battery = CONFIG.flashBattery; s.flashOn = false; }
  W.survivors.push(s); return s;
}
export const agentById = (W, id) => id === ENTITY_ID ? W.monster : W.survivors.find(s => s.id === id);

/* =====================================================================
   ONE SIM TICK
   ===================================================================== */
export function step(W, dt) {
  bindRound(W); if (W.over) return;
  W.elapsed += dt; W.timeLeft -= dt;
  const m = W.monster; const wasFrozen = m.frozen; m.frozen = W.elapsed < CONFIG.freezeTime;
  if (wasFrozen && !m.frozen) emit({ t: 'unfreeze', ab: m.ability });
  m.pounceT = Math.max(0, (m.pounceT || 0) - dt);
  for (const s of W.survivors) { s.downT = Math.max(0, (s.downT || 0) - dt); s.pushCD = Math.max(0, (s.pushCD || 0) - dt); if (!m.frozen) updateCamp(s, dt); }
  updateMimic(m, dt); m.cooldown = Math.max(0, m.cooldown - dt); m.biteCD = Math.max(0, m.biteCD - dt); m.ripCD = Math.max(0, m.ripCD - dt); m.ripT = Math.max(0, m.ripT - dt);
  m.atkLock = Math.max(0, m.atkLock - dt); m.swipeCD = Math.max(0, m.swipeCD - dt); updateBurst(m, dt);
  // real players: apply what they sent (movement is checked, not trusted)
  for (const a of [m, ...W.survivors]) if (a.human) {
    if (a.input) applyHuman(a, a.input, dt);
    while (a.actions.length) doAction(a, a.actions.shift());
  }
  for (const s of W.survivors) if (s.alive && !s.human) updateBotSurvivor(s, dt);
  if (!m.human && !m.absent) updateMonsterBot(m, dt);
  if (!m.absent && !m.frozen) { m.seenT -= dt; if (m.seenT <= 0) { m.seenT = 0.1; m.seen = W.survivors.filter(s => s.alive && !s.inVent && canSee(m, s)).map(s => s.id); } }
  updateSanity(dt); updateVentRips(dt); updateBlackouts(dt); updateBreaker(dt); if (W.lastLight) { updateLastLight(W); updateFlashlights(dt); } if (W.watcher && !m.frozen) updateWatcher(W.watcher, dt);
  if (W.lagComp) recordHistory(W);
  // win check
  const alive = W.survivors.filter(s => s.alive).length;
  // BLACKOUT SHIFT: when the last 30 s start, every light on the map dies for a few seconds
  if (CONFIG.surgeDark && lateRound() && !W.surged) { W.surged = true; W.allDarkT = CONFIG.surgeDark; emit({ t: 'surge' }); }
  if (W.allDarkT > 0) W.allDarkT = Math.max(0, W.allDarkT - dt);
  if (CONFIG.wallShifts) for (let i = 0; i < CONFIG.shiftTimes.length; i++) { W.shifted = W.shifted || [];
    if (!W.shifted[i] && W.timeLeft <= CONFIG.shiftTimes[i] && CONFIG.shiftTimes[i] < CONFIG.roundTime) { W.shifted[i] = true; wallShift(i + 1); } }
  if (alive === 0 && W.survivors.length) endRound('monster'); else if (W.timeLeft <= 0) endRound('survivors');
}
/* ---------- WRONG WAY: the maze rearranges ----------
   Opens some walls and raises others. A wall never rises on anyone (alive or
   dead), on a vent or in front of one, and the maze always stays connected. */
function wallShift(n) {
  const map = MAP, N = map.N, S = map.S, T = CONFIG.wallThick, R = makeRng(G.seed + '#shift' + n);
  const box = (k, x, y, pad) => k === 'h' ? { x0: x * S - T / 2 - pad, x1: (x + 1) * S + T / 2 + pad, z0: y * S - T / 2 - pad, z1: y * S + T / 2 + pad }
                                          : { x0: x * S - T / 2 - pad, x1: x * S + T / 2 + pad, z0: y * S - T / 2 - pad, z1: (y + 1) * S + T / 2 + pad };
  const inBox = (b, p) => p.x > b.x0 && p.x < b.x1 && p.z > b.z0 && p.z < b.z1;
  const agents = [G.monster, ...G.survivors].filter(a => !a.absent);
  const Bk = G.breaker;
  const ventOn = (k, x, y) => G.vents.some(v => inBox(box(k, x, y, 0.05), { x: v.px, z: v.pz })) || (Bk && Bk.wall[0] === k && Bk.wall[1] === x && Bk.wall[2] === y);   // vents and the breaker's wall stay
  const unsafe = (k, x, y) => agents.some(a => inBox(box(k, x, y, 0.75), a.pos)) || G.vents.some(v => inBox(box(k, x, y, 0.6), v.front))
    || (Bk && [{ x: Bk.x, z: Bk.z }, ...Bk.levers.map(L => L.stand)].some(p => inBox(box(k, x, y, 0.8), p)));
  const reach = () => { const d = bfs(map, 0, 0).dist; let c = 0; for (const x of d) if (x >= 0) c++; return c; };
  const total = reach(), walls = [], gaps = [];
  for (let y = 1; y < N; y++) for (let x = 0; x < N; x++) (map.h[y][x] ? walls : gaps).push(['h', x, y]);
  for (let y = 0; y < N; y++) for (let x = 1; x < N; x++) (map.v[y][x] ? walls : gaps).push(['v', x, y]);
  const K = Math.max(4, Math.round(N * N * CONFIG.shiftFrac)), ch = [];
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  let opened = 0; for (const [k, x, y] of shuffle(walls)) { if (opened >= K) break; if (ventOn(k, x, y)) continue; map[k][y][x] = false; ch.push([k, x, y, 0]); opened++; }
  let closed = 0; for (const [k, x, y] of shuffle(gaps)) { if (closed >= K) break; if (unsafe(k, x, y)) continue;
    map[k][y][x] = true; if (reach() < total) { map[k][y][x] = false; continue; } ch.push([k, x, y, 1]); closed++; }
  setWorld(map); G.boxes = BOXES;
  for (const a of agents) { a.path = []; a.repathT = 0; a.think = 0; }
  emit({ t: 'shift', n, ch });
}
/* =====================================================================
   BREAKER: a two-lever cabinet near the center of the map. Two different
   players (survivors, or a disguised Entity faking it) must have a lever down
   at the same time; then every survivor sees the Entity through walls.
   ===================================================================== */
function placeBreaker(map, rnd, vents, agents) {
  // mounted flat against a wall of one of the most central cells, facing into the cell
  const N = map.N, S = map.S, T = CONFIG.wallThick, mid = (N - 1) / 2, cells = [];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) cells.push({ x, y, d: Math.hypot(x - mid, y - mid) + rnd() * 0.8 });
  cells.sort((a, b) => a.d - b.d);
  const W2 = 0.75, D2 = 0.28;                                                    // 1.5 m wide, 0.56 m deep
  for (const c of cells.slice(0, 20)) {
    const walls = [['h', c.x, c.y, 0, 1], ['h', c.x, c.y + 1, 0, -1], ['v', c.x, c.y, 1, 0], ['v', c.x + 1, c.y, -1, 0]].filter(([k, x, y]) => map[k][y][x]);
    for (let i = walls.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [walls[i], walls[j]] = [walls[j], walls[i]]; }
    for (const [k, wx, wy, nx, nz] of walls) {
      const off = T / 2 + D2 + 0.01;
      const cx = k === 'h' ? (wx + 0.5) * S : wx * S + nx * off, cz = k === 'h' ? wy * S + nz * off : (wy + 0.5) * S;
      const along = { x: -nz, z: nx };
      if (vents.some(v => Math.hypot(v.px - cx, v.pz - cz) < 2.0 || Math.hypot(v.front.x - cx, v.front.z - cz) < 1.8)) continue;   // not on top of a vent
      if (agents.some(a => Math.hypot(a.pos.x - cx, a.pos.z - cz) < 1.6)) continue;
      const lever = sd => ({ x: cx + along.x * 0.42 * sd + nx * 0.3, z: cz + along.z * 0.42 * sd + nz * 0.3,
        stand: { x: cx + along.x * 0.42 * sd + nx * 0.95, z: cz + along.z * 0.42 * sd + nz * 0.95 }, downT: 0, by: null });
      const levers = [lever(-1), lever(1)];
      if (levers.some(L => pointBlocked(L.stand.x, L.stand.z, 0.4))) continue;   // room to stand at both levers
      const box = { x0: cx - Math.abs(along.x) * W2 - Math.abs(nx) * D2, x1: cx + Math.abs(along.x) * W2 + Math.abs(nx) * D2,
                    z0: cz - Math.abs(along.z) * W2 - Math.abs(nz) * D2, z1: cz + Math.abs(along.z) * W2 + Math.abs(nz) * D2 };
      map.props = (map.props || []).concat([box]);
      return { x: cx, z: cz, nx, nz, yaw: Math.atan2(nx, nz), levers, cd: 0, wall: [k, wx, wy] };
    }
  }
  return null;
}
/** the lever this agent can pull right now (same rules as the on-screen prompt), or null */
export function usableLever(a) {
  const B = G.breaker; if (!B || B.cd > 0 || a.inVent) return null;
  if (a.isMonster && !a.disguised) return null;                // only a disguised Entity can pretend to help
  if ((a.pos.x - B.x) * B.nx + (a.pos.z - B.z) * B.nz < 0.2) return null;   // must be in front of the cabinet
  const fx = -Math.sin(a.yaw), fz = -Math.cos(a.yaw); let best = null, bd = 1e9;
  B.levers.forEach((L, i) => { if (L.downT > 0) return; const dx = L.x - a.pos.x, dz = L.z - a.pos.z, d = Math.hypot(dx, dz);
    if (d > 1.35 || d >= bd || (d > 0.25 && (dx * fx + dz * fz) / d < 0.3)) return; best = i; bd = d; });
  return best;
}
function pullLever(a, i) {
  const B = G.breaker, L = B.levers[i]; if (L.downT > 0 || B.cd > 0) return;
  L.downT = CONFIG.leverHold; L.by = a.id; emit({ t: 'lever', i, down: true, by: a.id });
  const O = B.levers[1 - i];
  if (O.downT > 0 && O.by !== a.id) {   // two different people: it fires
    B.cd = CONFIG.breakerCooldown; G.pingT = CONFIG.pingTime;
    for (const l of B.levers) { l.downT = 0; l.by = null; }
    emit({ t: 'ping', x: G.monster.pos.x, z: G.monster.pos.z });
  }
}
function updateBreaker(dt) {
  const B = G.breaker; if (!B) return;
  B.cd = Math.max(0, B.cd - dt); G.pingT = Math.max(0, (G.pingT || 0) - dt);
  B.levers.forEach((L, i) => { if (L.downT > 0) { L.downT -= dt; if (L.downT <= 0) { L.downT = 0; L.by = null; emit({ t: 'lever', i, down: false }); } } });
}
/* Bot survivors and the breaker:
   - answer: if someone holds a lever or is standing ready at one, the closest free bot within
     CONFIG.botLeverRange heads to the other lever
   - start it: a calm bot near the center sometimes walks to a lever and waits there for a partner
   - at a lever: pull as soon as the other lever is held, or someone is standing ready at it
   A disguised Entity standing at a lever counts as a partner. Bots fall for it. */
function leverPartners(s) {   // who counts as "a person" at the breaker: survivors and a disguised Entity
  return [...G.survivors.filter(a => a !== s && a.alive && !a.inVent), ...(G.monster.disguised && !G.monster.absent ? [G.monster] : [])];
}
const leverEngaged = i => G.survivors.some(a => a.alive && !a.human && (a.state === 'toLever' || a.state === 'atLever') && a.leverGoal === i);
function botBreaker(s, dt, threat) {
  const B = G.breaker, busy = s.state === 'toLever' || s.state === 'atLever';
  if (!B || B.cd > 0 || threat || s.state === 'flee' || s.state === 'toVent' || s.downT > 0) { if (busy) { s.state = 'wander'; s.think = 0; } return false; }
  if (!busy) {
    const ppl = leverPartners(s);
    let want = -1;
    for (let i = 0; i < 2; i++) { const o = 1 - i, L = B.levers[i];
      const someoneAt = (L.downT > 0 && L.by !== s.id) || ppl.some(a => dist2(a.pos, L.stand) < 1.3);
      if (someoneAt && B.levers[o].downT <= 0 && !leverEngaged(o)) want = o; }
    if (want >= 0) {   // answer the call, if I'm the closest free bot in range
      const stand = B.levers[want].stand, d = dist2(s.pos, stand); if (d > CONFIG.botLeverRange) return false;
      const rivals = G.survivors.filter(a => a !== s && a.alive && !a.human && !a.inVent && a.state !== 'flee' && a.state !== 'toLever' && a.state !== 'atLever' && dist2(a.pos, stand) < d);
      if (rivals.length) return false;
    } else {           // nobody's there: maybe start it myself
      if (leverEngaged(0) || leverEngaged(1) || G.monster.frozen) return false;
      const k = Math.floor(Math.random() * 2), d = dist2(s.pos, B.levers[k].stand);
      if (d > CONFIG.botLeverRange * 0.9 || Math.random() > dt * CONFIG.botLeverStart) return false;
      want = k;
    }
    s.state = 'toLever'; s.leverGoal = want; s.waitT = 0; s.path = pathToPoint(s, B.levers[want].stand);
  }
  const L = B.levers[s.leverGoal], O = B.levers[1 - s.leverGoal];
  if (L.downT > 0) { s.state = 'wander'; s.think = 0; return false; }          // someone else took my lever
  if (s.state === 'toLever') {
    if (dist2(s.pos, L.stand) > 0.45) {
      const moved = followPath(s, speedOf('walk'), dt); s.mode = moved ? 'walk' : 'idle'; s.moving = moved; s.crouching = false; updateStamina(s, dt);
      if (!moved) s.path = pathToPoint(s, L.stand);
      s.waitT += dt; if (s.waitT > 25) { s.state = 'wander'; s.think = 0; }
      return true;
    }
    s.state = 'atLever'; s.waitT = 0;
  }
  // waiting at my lever
  s.yaw = Math.atan2(-(L.x - s.pos.x), -(L.z - s.pos.z)); s.moving = false; s.mode = 'idle'; s.crouching = false; updateStamina(s, dt); s.waitT += dt;
  const partner = (O.downT > 0 && O.by !== s.id) || leverPartners(s).some(a => dist2(a.pos, O.stand) < 1.1);
  if (partner) { pullLever(s, s.leverGoal); s.state = 'wander'; s.think = 1.5; return true; }
  if (s.waitT > 6) { s.state = 'wander'; s.think = 0; return false; }     // nobody came
  return true;
}
function endRound(winner) { G.over = true; G.winner = winner; emit({ t: 'end', winner, time: fmt(CONFIG.roundTime - Math.max(0, G.timeLeft)) }); }

/* =====================================================================
   REAL PLAYERS: inputs and actions
   input = {x,z,yaw,pitch,mode,moving,crouch,lean,leanOff}
   ===================================================================== */
export function updateStamina(s, dt) {
  if (s.exhausted) { s.exhaustT -= dt; s.stamina = Math.min(1, 1 - s.exhaustT / CONFIG.exhaustCooldown); if (s.exhaustT <= 0) { s.exhausted = false; s.stamina = 1; } return; }
  if (s.mode === 'sprint') { s.stamina -= dt / CONFIG.sprintTime; if (s.stamina <= 0) { s.stamina = 0; s.exhausted = true; s.exhaustT = CONFIG.exhaustCooldown; } }
  else s.stamina = Math.min(1, s.stamina + CONFIG.staminaRegen * dt);
}
function applyHuman(a, inp, dt) {
  if (!a.alive) return;
  a.lookBack = !!inp.lb;
  if (a.battery != null) { const on = !!inp.fl && a.battery > 0 && canLight(a); if (on !== !!a.flashOn) { a.flashOn = on; emit({ t: 'flash', id: a.id, on: on ? 1 : 0 }); } }
  a.yaw = +inp.yaw || 0; a.pitch = clamp(+inp.pitch || 0, -1.35, 1.35); a.lean = clamp(+inp.lean || 0, -1, 1); a.leanOff = clamp(+inp.leanOff || 0, -(a.isMonster ? CONFIG.leanEntity : CONFIG.leanSurvivor), a.isMonster ? CONFIG.leanEntity : CONFIG.leanSurvivor);
  const stuck = a.inVent || a.jumpT != null || a.downT > 0 || (a.isMonster && (a.frozen || a.ripT > 0));
  if (stuck) { a.moving = false; a.mode = 'idle'; a.crouching = false; a.budget = 0; if (!a.isMonster) updateStamina(a, dt); return; }
  a.crouching = !!inp.crouch;
  let speed, mode = inp.moving ? inp.mode : 'idle';
  if (!['idle', 'crouch', 'walk', 'sprint'].includes(mode)) mode = 'walk';
  if (a.isMonster) { speed = entitySpeed(a) * (a.crouching ? CONFIG.entityCrouchSpeed : 1); if (mode !== 'idle') mode = a.crouching ? 'crouch' : 'walk'; }
  else { if (mode === 'sprint' && (a.exhausted || a.stamina <= 0)) mode = 'walk'; speed = speedOf(mode); }
  // movement budget: what this player could have covered at their allowed speed (+25% for network jitter)
  a.budget = Math.min((a.budget || 0) + speed * dt * 1.25, 0.9 + speed * 0.12);
  const tx = +inp.x, tz = +inp.z;
  if (isFinite(tx) && isFinite(tz)) {
    const dx = tx - a.pos.x, dz = tz - a.pos.z, d = Math.hypot(dx, dz);
    if (d > 1e-4) {
      const st = Math.min(d, a.budget); a.pos.x += dx / d * st; a.pos.z += dz / d * st; collide(a.pos, a.radius); a.budget -= st;
      if (d - st > 0.75 || Math.hypot(a.pos.x - tx, a.pos.z - tz) > 0.75) a.corrected = true;   // too fast or through a wall: snap them back
    }
  }
  a.mode = mode; a.moving = mode !== 'idle';
  if (!a.isMonster) updateStamina(a, dt);
}
/** action = {a:'use'} | {a:'attack',type:'bite'|'swipe'} | {a:'ability'} | {a:'pick',ab:'dash'|'mimic'} */
function doAction(a, act) {
  if (G.over || !a.alive || !act) return;
  if (act.a === 'use') useAction(a);
  else if (a.isMonster && act.a === 'attack' && (act.type === 'bite' || act.type === 'swipe')) entityAttack(a, act.type, act.el);
  else if (a.isMonster && act.a === 'ability') useAbility(a);
  else if (!a.isMonster && act.a === 'push') shove(a);
  else if (!a.isMonster && a.admin && act.a === 'costume' && (act.v === 1 || act.v === 2)) { a.costume = a.costume === act.v ? 0 : act.v; emit({ t: 'costume', id: a.id, v: a.costume }); }   // admin only: look like the Entity (1) or the Watcher (2). Purely cosmetic
  else if (a.isMonster && act.a === 'pick' && a.frozen && (act.ab === 'dash' || act.ab === 'mimic')) { a.ability = act.ab; emit({ t: 'ability', ab: act.ab }); }
}
/** the vent this agent can use right now (same rules as the on-screen prompt) */
/** true if the agent is on the vent's open side of the wall (not behind it) with a clear line to it */
export function ventSideOK(a, v) {
  return (a.pos.x - v.px) * v.nx + (a.pos.z - v.pz) * v.nz > 0.05 && los(a.pos.x, a.pos.z, v.front.x, v.front.z);
}
/* ---------- THE WATCHER ----------
   A tall figure that only moves while no survivor is looking at it. It glides to the nearest survivor
   and pins them (to a wall if one is right there, otherwise to the floor), then vanishes and turns up elsewhere. */
function looksAt(s, p) {
  if (!s.alive || s.inVent) return false;
  const dx = p.x - s.pos.x, dz = p.z - s.pos.z, d = Math.hypot(dx, dz); if (d > CONFIG.watcherSight) return false;
  const yaw = s.yaw + (s.lookBack ? Math.PI : 0), fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  if (d > 0.5 && (fx * dx + fz * dz) / d < Math.cos(CONFIG.watcherView)) return false;
  return los(s.pos.x, s.pos.z, p.x, p.z, 0.05);
}
function placeWatcher(w) {   // somewhere nobody can see, well away from everyone
  const N = MAP.N, S = MAP.S, alive = G.survivors.filter(s => s.alive);
  for (let gap = 18; gap >= 0; gap -= 3) for (let k = 0; k < 120; k++) {
    const c = w.cells[Math.floor(w.rng() * w.cells.length)], p = { x: (c % N + 0.5) * S, z: (((c / N) | 0) + 0.5) * S };
    if (alive.every(s => dist2(s.pos, p) >= gap && !looksAt(s, p))) { w.pos = p; w.yaw = w.rng() * 6.28; w.path = []; return; } }
}
function wallNear(p) {   // closest wall direction within reach, for a wall pin
  let best = null;
  for (let k = 0; k < 16; k++) { const a = k / 16 * Math.PI * 2, dx = Math.cos(a), dz = Math.sin(a);
    for (let d = 0.3; d <= 1.25; d += 0.05) if (!los(p.x, p.z, p.x + dx * d, p.z + dz * d, 0.02)) { if (!best || d < best.d) best = { dx, dz, d }; break; } }
  return best;
}
function pinSurvivor(w, v) {
  const wall = wallNear(v.pos);
  if (wall) {   // slammed back against the wall, it's right in your face
    v.pos.x += wall.dx * (wall.d - 0.36); v.pos.z += wall.dz * (wall.d - 0.36); collide(v.pos, v.radius);
    v.yaw = Math.atan2(wall.dx, wall.dz);
    w.pos = { x: v.pos.x - wall.dx * 0.62, z: v.pos.z - wall.dz * 0.62 };
  } else {      // thrown to the floor, it stands over you
    const dx = w.pos.x - v.pos.x, dz = w.pos.z - v.pos.z, d = Math.hypot(dx, dz) || 1;
    w.pos = { x: v.pos.x + dx / d * 0.55, z: v.pos.z + dz / d * 0.55 }; collide(w.pos, 0.25);
  }
  w.yaw = Math.atan2(-(v.pos.x - w.pos.x), -(v.pos.z - w.pos.z));
  w.state = 'pin'; w.t = CONFIG.watcherPin; w.victim = v.id; w.path = [];
  v.downT = Math.max(v.downT || 0, CONFIG.watcherPin); v.pinWall = !!wall; v.moving = false; v.mode = 'idle'; v.path = [];
  if (!v.human) { v.state = 'flee'; v.fleeT = 4; v.think = 0; }
  v.sanity = Math.max(v.sanity, CONFIG.watcherSanity * ventLimits().death);   // no hiding in a vent right after
  emit({ t: 'wPin', id: v.id, wall: wall ? 1 : 0, x: r2(v.pos.x), z: r2(v.pos.z), yaw: r2(v.yaw) });
}
function updateWatcher(w, dt) {
  w.moving = false;
  if (w.state === 'gone') { w.t -= dt; if (w.t <= 0) { placeWatcher(w); w.state = 'idle'; } return; }
  if (w.state === 'pin') { w.t -= dt; const v = agentById(G, w.victim);
    if (w.t <= 0 || !v || !v.alive) { w.state = 'gone'; w.t = CONFIG.watcherGone; w.victim = -1; if (v) v.pinWall = false; emit({ t: 'wGone', x: r2(w.pos.x), z: r2(w.pos.z) }); }
    return; }
  const alive = G.survivors.filter(s => s.alive);
  let tgt = null, td = 1e9; for (const s of alive) { if (s.inVent) continue; const d = dist2(w.pos, s.pos); if (d < td) { td = d; tgt = s; } }
  if (alive.some(s => looksAt(s, w.pos))) { w.state = 'idle'; if (tgt) turnToward(w, Math.atan2(-(tgt.pos.x - w.pos.x), -(tgt.pos.z - w.pos.z)), dt * 1.5); return; }   // frozen while watched
  if (!tgt) return;
  w.state = 'move'; w.repathT -= dt;
  if (w.repathT <= 0 || !w.path.length) { w.path = pathToPoint(w, tgt.pos); w.repathT = 0.4; }
  w.moving = followPath(w, CONFIG.watcherSpeed, dt);
  if (td < CONFIG.watcherCatch + 0.4 && dist2(w.pos, tgt.pos) < CONFIG.watcherCatch && !(tgt.downT > 0) && tgt.jumpT == null) pinSurvivor(w, tgt);
}
/* ---------- LAST LIGHT ---------- */
export const mimicLight = m => !!(G && G.lastLight && m.isMonster && m.ability === 'mimic');   // LAST LIGHT Mimic: flashlight instead of swipe
const canLight = a => a.alive !== false && !a.inVent && (!a.isMonster || (mimicLight(a) && a.disguised));
function computeDark(W) {
  const N = W.map.N, S = W.map.S, lit = new Uint8Array(N * N);
  for (const L of W.map.lights) if (L.state !== 'dead') lit[Math.min(N - 1, Math.floor(L.x / S)) + Math.min(N - 1, Math.floor(L.z / S)) * N] = 1;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const c = x + y * N;
    W.lastDark[c] = (lit[c] || (x > 0 && lit[c - 1]) || (x < N - 1 && lit[c + 1]) || (y > 0 && lit[c - N]) || (y < N - 1 && lit[c + N])) ? 0 : 1; }
}
/** kills the lights that are due (runs on the server, offline, and on online clients from the synced clock); returns the ones that just died */
export function updateLastLight(W) {
  const LL = W && W.lastLight; if (!LL) return null; let died = null;
  while (LL.next < LL.order.length && LL.order[LL.next].at <= W.elapsed) { const o = LL.order[LL.next++], L = W.map.lights[o.i];
    if (L.state !== 'dead') { L.state = 'dead'; L.level = 0; LL.dead++; (died || (died = [])).push(o.i); } }
  if (died) computeDark(W); return died;
}
export const lastLightFrac = () => G && G.lastLight && G.lastLight.total ? G.lastLight.dead / G.lastLight.total : 0;
function updateFlashlights(dt) {
  for (const s of [...G.survivors, G.monster]) { if (s.battery == null) continue;
    if (!canLight(s)) { if (s.flashOn) { s.flashOn = false; emit({ t: 'flash', id: s.id, on: 0 }); } }
    if (!s.human && canLight(s)) {   // bots: light on when it's dark around them and they're on the move
      const want = isDark(s.pos) && s.battery > 4 && (s.moving || s.state === 'flee');
      if (want !== s.flashOn && (s.flashT = (s.flashT || 0) - dt) <= 0) { s.flashOn = want; s.flashT = 1.5; emit({ t: 'flash', id: s.id, on: want ? 1 : 0 }); } }
    if (s.flashOn) { s.battery = Math.max(0, s.battery - dt); if (s.battery <= 0) { s.flashOn = false; emit({ t: 'flash', id: s.id, on: 0, dead: 1 }); } }
    else s.battery = Math.min(CONFIG.flashBattery, s.battery + CONFIG.flashRecharge * dt); }
}
/** camping: a survivor who stays within CONFIG.campRadius for CONFIG.campTime (vent time included) gets pinged
    to the Entity for CONFIG.campPingTime, then the count starts over if they're still there */
function updateCamp(s, dt) {
  s.campPingT = Math.max(0, (s.campPingT || 0) - dt); s.camped = s.campPingT > 0;
  if (!s.alive) { s.campT = 0; s.campPingT = 0; s.camped = false; return; }
  if (!s.campAt || dist2(s.pos, s.campAt) > CONFIG.campRadius) { s.campAt = { x: s.pos.x, z: s.pos.z }; s.campT = 0; return; }
  s.campT = (s.campT || 0) + dt;
  if (s.campT >= CONFIG.campTime) { s.campT = 0; s.campPingT = CONFIG.campPingTime; s.camped = true; emit({ t: 'camp', id: s.id }); }
}
/** final stretch of the round: the vent meter shrinks to CONFIG.lateVentTime seconds */
export const lateRound = () => G.timeLeft <= CONFIG.redTime;
/** vent meter thresholds right now (warning, smilers appear, death), scaled down in the final 30 s */
export function ventLimits() { const k = lateRound() ? CONFIG.lateVentTime / CONFIG.ventDeath : 1;
  return { k, warn: CONFIG.ventWarn * k, smilers: CONFIG.ventSmilers * k, death: CONFIG.ventDeath * k }; }
export const canHide = s => true;   // vents stay open; only the stay is capped late in the round
export function usableVent(a) {
  const fx = -Math.sin(a.yaw), fz = -Math.cos(a.yaw); let best = null, bd = 1e9;
  for (const v of G.vents) {
    if (v.broken) continue;
    if (a.isMonster ? a.disguised : (v.occupant || a.ventCD > 0 || !canHide(a))) continue;
    if (!ventSideOK(a, v)) continue;                                  // not through the wall
    const dx = v.face.x - a.pos.x, dz = v.face.z - a.pos.z, d = Math.hypot(dx, dz);
    if (d > 1.5 || d >= bd) continue;
    if (d > 0.2 && (dx * fx + dz * fz) / d < 0.35) continue;          // must roughly face it
    best = v; bd = d;
  }
  return best;
}
function useAction(a) {
  if (a.jumpT != null) return;
  if (a.inVent) { exitVent(a); return; }
  const L = usableLever(a); if (L != null) { pullLever(a, L); return; }
  const v = usableVent(a); if (!v) return;
  if (a.isMonster) ripVent(a, v); else enterVent(a, v);
}

/* =====================================================================
   SHARED HELPERS
   ===================================================================== */
export function isWet(pos) { if (!MAP || !MAP.wet) return false; const [cx, cy] = cellOf(pos); return MAP.wet.has(cx + cy * MAP.N); }
export function noiseRadius(s) { if (!s.alive || !s.moving || s.inVent) return 0; return noiseBase(s) * (lateRound() ? 1.5 : 1); }   // last 30 s: footsteps carry farther
function noiseBase(s) { const w = isWet(s.pos);
  if (s.mode === 'sprint') return CONFIG.hearSprint * (w ? 1.3 : 1); if (s.mode === 'walk') return CONFIG.hearWalk * (w ? 2 : 1); return w ? 5 : 0; }
function followPath(a, speed, dt) {
  if (!a.path.length || speed <= 0) return false;
  while (a.path.length > 1 && los(a.pos.x, a.pos.z, a.path[1].x, a.path[1].z, a.radius * 0.95)) a.path.shift();
  const wp = a.path[0]; let dx = wp.x - a.pos.x, dz = wp.z - a.pos.z; const d = Math.hypot(dx, dz);
  if (d < 0.35) { a.path.shift(); return a.path.length > 0; }
  dx /= d; dz /= d; const st = Math.min(d, speed * dt); a.pos.x += dx * st; a.pos.z += dz * st; collide(a.pos, a.radius);
  turnToward(a, Math.atan2(-dx, -dz), dt * 7); return true;
}
function pathToPoint(a, pt) {
  const [sx, sy] = cellOf(a.pos), [tx, ty] = cellOf(pt); const res = bfs(MAP, sx, sy);
  const path = pathFrom(MAP, res, sx, sy, tx + ty * MAP.N); path.push({ x: pt.x, z: pt.z }); return path;
}
export function blackoutAt(x, z) { for (const b of G.blackouts) if (Math.hypot(x - b.x, z - b.z) < b.r) return b; return null; }
export function isDark(p) { if (G && G.allDarkT > 0) return true;
  if (G && G.lastDark) { const [cx, cy] = cellOf(p); if (G.lastDark[cx + cy * MAP.N]) return true; }   // LAST LIGHT: no working light in or next to this cell   // BLACKOUT SHIFT power surge: every light is out
  const b = blackoutAt(p.x, p.z); return !!(b && b.t >= 1.4 && b.t < b.dur); }   // fully out (after the warning flicker)

/* =====================================================================
   BOT SURVIVOR AI  (fills empty slots)
   ===================================================================== */
function wanderPath(s, away) {   // away: a point to end up well clear of (used to break up camping)
  // prefer spots away from the other survivors so the group spreads out
  const [sx, sy] = cellOf(s.pos), res = bfs(MAP, sx, sy), N = MAP.N, others = G.survivors.filter(o => o !== s && o.alive).map(o => cellOf(o.pos));
  let best = -1, bs = -1e9;
  for (let i = 0; i < res.dist.length; i++) { const d = res.dist[i]; if (d < 3 || d > (away ? 16 : 10)) continue;
    const x = i % N, y = (i / N) | 0; if (away && dist2({ x: (x + 0.5) * MAP.S, z: (y + 0.5) * MAP.S }, away) < CONFIG.campRadius + 4) continue; let near = 99; for (const [ox, oy] of others) near = Math.min(near, Math.abs(ox - x) + Math.abs(oy - y));
    const sc = Math.min(near, 6) * 1.2 + Math.random() * 4; if (sc > bs) { bs = sc; best = i; } }
  return best < 0 ? [] : pathFrom(MAP, res, sx, sy, best);
}
function fleePath(s) {
  const m = G.monster, N = MAP.N; const [mx, my] = cellOf(m.pos), [sx, sy] = cellOf(s.pos);
  const dm = bfs(MAP, mx, my).dist; const me = sx + sy * N;
  const mc = mx + my * N;
  for (const block of [n => n !== me && dm[n] <= 1, n => n === mc && n !== me, () => false]) {   // avoid the Entity's area; if boxed in, just avoid its exact cell
    const db = bfs(MAP, sx, sy, block); let best = -1, bs = -1e9;
    for (let c = 0; c < N * N; c++) { if (db.dist[c] <= 0 || db.dist[c] > 7) continue; const sc = dm[c] * 1.0 - db.dist[c] * 0.45 + Math.random() * 0.6; if (sc > bs) { bs = sc; best = c; } }
    if (best >= 0) return pathFrom(MAP, db, sx, sy, best);
  }
  return [];
}
function nearbyHideVent(s) {
  // a free vent that's close to us and not closer to the Entity than to us
  const m = G.monster; let best = null, bd = 1e9;
  for (const v of G.vents) { if (v.broken || v.occupant) continue; const d = dist2(s.pos, v.front); if (d > 9) continue;
    if (dist2(m.pos, v.front) < d + 2.5) continue; if ((s.botVentCD || 0) > 0 || !canHide(s)) continue; if (d < bd) { bd = d; best = v; } }
  return best;
}
function updateBotSurvivor(s, dt) {
  const m = G.monster, dm = dist2(s.pos, m.pos);
  s.botVentCD = Math.max(0, (s.botVentCD || 0) - dt);
  if (s.downT > 0) { s.moving = false; s.mode = 'idle'; s.path = []; s.think = 0; updateStamina(s, dt); return; }   // shoved over
  if (s.inVent) {   // hiding: leave before the smilers come, or once things are quiet
    s.hideT = (s.hideT || 0) + dt; const near = !m.frozen && dm < 12;
    if (near) s.calmT = 0; else s.calmT = (s.calmT || 0) + dt;
    const L = ventLimits();
    if (s.sanity >= L.warn - (2 + (s.id % 3) * 0.7) * L.k || (s.hideT > 5 && s.calmT > 4)) { exitVent(s); s.botVentCD = 15; s.hideT = 0; s.state = near ? 'flee' : 'wander'; s.think = 0; }
    return;
  }
  const sightR = (isDark(s.pos) || isDark(m.pos)) ? (s.flashOn ? 12 : CONFIG.darkVision) : 16;
  const threat = !m.frozen && !m.disguised && (dm < 5 || (dm < sightR && los(s.pos.x, s.pos.z, m.pos.x, m.pos.z)));
  if (threat && s.state !== 'toVent') {
    // first reaction: is there a vent we can reach before it reaches us?
    const v = (dm > 4 && s.sanity < 4) ? nearbyHideVent(s) : null;
    if (v) { s.state = 'toVent'; s.ventGoal = v; s.path = pathToPoint(s, v.front); s.think = 3; }
    else { if (s.state !== 'flee') s.think = 0; s.state = 'flee'; s.fleeT = 4; }
  }
  else if (s.state === 'flee') { s.fleeT -= dt; if (s.fleeT <= 0) { s.state = 'wander'; s.think = 0; } }
  if (s.state === 'toVent') {
    const v = s.ventGoal;
    if (!v || v.broken || v.occupant || dist2(m.pos, v.front) < 1.5) { s.state = 'flee'; s.fleeT = 3; s.think = 0; }
    else if (dist2(s.pos, v.front) < 0.7) { enterVent(s, v); s.hideT = 0; s.calmT = 0; s.state = 'hiding'; return; }
  }
  if (botBreaker(s, dt, threat)) return;
  // don't sit in one spot long enough to get revealed
  if (!s.inVent && (s.state === 'idle' || s.state === 'wander') && s.campT > CONFIG.campWarn - 4 && s.campNudge !== s.campAt) { s.campNudge = s.campAt; s.state = 'wander'; s.path = wanderPath(s, s.campAt); s.think = 12; }
  s.think -= dt;
  if (s.state !== 'toVent' && (s.think <= 0 || (s.state === 'wander' && !s.path.length))) {
    if (s.state === 'flee') { s.path = fleePath(s); s.think = 0.5; }
    else if (s.state === 'idle') { s.state = 'wander'; s.path = wanderPath(s); s.think = 7 + Math.random() * 6; }
    else if (Math.random() < 0.3) { s.state = 'idle'; s.path = []; s.think = 2 + Math.random() * 4; }
    else { s.state = 'wander'; s.path = wanderPath(s); s.think = 7 + Math.random() * 6; }
  }
  // sprint in bursts so the bar never empties (unless it's right on top of us)
  let want = 'walk';
  if (s.state === 'flee' || s.state === 'toVent') {
    if (s.exhausted) want = 'walk';
    else if (dm < 6) want = 'sprint';
    else { if (s.stamina < 0.25) s.recover = true; else if (s.stamina > 0.6) s.recover = false; want = s.recover ? 'walk' : 'sprint'; }
  }
  else if (s.state === 'idle') want = 'idle';
  else if (!m.frozen && dm < 22) want = 'crouch';            // sneak when it's around
  const moved = followPath(s, speedOf(want), dt);
  s.mode = moved ? want : 'idle'; s.moving = moved; s.crouching = want === 'crouch';
  updateStamina(s, dt);
  // unstick
  s.stuckT += dt; if (s.stuckT > 1.2) { if (moved && dist2(s.pos, s.lastPos) < 0.3) s.think = 0; s.stuckT = 0; s.lastPos = { ...s.pos }; }
}

/* =====================================================================
   ENTITY AI (when no human plays it) + vision
   ===================================================================== */
export function canSee(m, s) {
  const pts = [s.pos];   // AI ignores a peeking head; leaning is still drawn so real players can spot it
  const cosFov = Math.cos(CONFIG.visionFov * Math.PI / 360);
  const fx = -Math.sin(m.yaw), fz = -Math.cos(m.yaw); let range = CONFIG.visionRange * (s.mode === 'crouch' || s.mode === 'idle' ? 0.55 : 1);
  if (lateRound()) range *= CONFIG.entityRedVision;                                  // red lights: sees a little farther
  if (isDark(m.pos) || isDark(s.pos)) range = Math.min(range, CONFIG.entityDarkVision + CONFIG.lastDarkBonus * lastLightFrac());   // blackout: short sight (but better than survivors')
  if (s.flashOn && !s.inVent) range = Math.max(range, CONFIG.flashSight);   // a flashlight in the dark is a beacon
  for (const q of pts) { const dd = Math.hypot(q.x - m.pos.x, q.z - m.pos.z);
    if (dd > range) continue;
    if (((q.x - m.pos.x) * fx + (q.z - m.pos.z) * fz) / dd >= cosFov && los(m.pos.x, m.pos.z, q.x, q.z)) return true; }
  return false;
}
function perceive(m) {
  let seen = null, sd = 1e9, heard = null, hd = 1e9;
  for (const s of G.survivors) { if (!s.alive || s.inVent || s.costume) continue; const d = dist2(m.pos, s.pos);   // a costumed admin looks like one of its own: the bot ignores them
    if (d < sd && canSee(m, s)) { seen = s; sd = d; }
    const nr = noiseRadius(s); if (nr >= d && d < hd) { heard = s; hd = d; } }
  if (seen) { if (m.lastSeen) { const dx = seen.pos.x - m.lastSeen.x, dz = seen.pos.z - m.lastSeen.z, d = Math.hypot(dx, dz); if (d > 0.05) m.predDir = { x: dx / d, z: dz / d }; } m.lastSeen = { x: seen.pos.x, z: seen.pos.z }; m.lostHandled = false; }
  if (seen) { m.state = 'chase'; m.target = seen; m.sees = true; m.goal = { x: seen.pos.x, z: seen.pos.z }; m.infoT = 0; m.path = []; return; }
  m.sees = false;
  if (m.state === 'chase' && !m.lostHandled && m.lastSeen) { m.lostHandled = true;   // just lost sight: cut them off where they were heading
    if (m.predDir) for (let k = 4; k >= 1; k--) { const px = m.lastSeen.x + m.predDir.x * k, pz = m.lastSeen.z + m.predDir.z * k; if (!pointBlocked(px, pz, 0.4) && los(m.lastSeen.x, m.lastSeen.z, px, pz, 0.3)) { m.goal = { x: px, z: pz }; m.repathT = 0; m.path = []; break; } } }
  if (!heard) { let cd = 1e9; for (const s of G.survivors) if (s.alive && s.camped && !s.costume) { const d = dist2(m.pos, s.pos); if (d < cd) { cd = d; heard = s; } } }   // a revealed camper counts as a sound
  if (heard) { const g = { x: heard.pos.x, z: heard.pos.z }; if (!m.goal || dist2(g, m.goal) > 2.5) { m.goal = g; m.repathT = 0; } if (m.state !== 'chase') m.state = 'investigate'; m.infoT = 0; return; }
  m.infoT += 0.1;
}
function patrolGoal(m) {   // go check the places it hasn't looked at in a while
  const [sx, sy] = cellOf(m.pos), res = bfs(MAP, sx, sy), N = MAP.N; let best = 0, bs = -1e9;
  for (let i = 0; i < res.dist.length; i++) { const d = res.dist[i]; if (d < 4) continue; const sc = Math.min(G.elapsed - m.visit[i], 90) - d * 0.8 + Math.random() * 12; if (sc > bs) { bs = sc; best = i; } }
  return { x: (best % N + 0.5) * MAP.S, z: (((best / N) | 0) + 0.5) * MAP.S };
}
function updateMonsterBot(m, dt) {
  if (m.frozen) return;
  const [cx, cy] = cellOf(m.pos); m.visit[cx + cy * MAP.N] = G.elapsed;
  m.perceiveT -= dt; if (m.perceiveT <= 0) { m.perceiveT = 0.1; perceive(m); }
  if (m.ripT > 0) { m.moving = false; return; }
  if (m.ability === 'mimic') {   // disguise while hunting; unveil when close to a survivor it can see
    if (!m.disguised && m.mimicCD <= 0 && m.revealT <= 0 && !m.sees) toggleMimic(m);
  }
  if (m.ventWatch && (m.ventWatch.broken || m.sees)) { m.ventWatch = null; m.watchT = 0; }
  let speed = entitySpeed(m); let moved = false; m.crouching = false;
  if (m.state === 'chase' && m.sees && m.target && m.target.alive) {
    let dx = m.target.pos.x - m.pos.x, dz = m.target.pos.z - m.pos.z; const d = Math.hypot(dx, dz);
    if (d > 3 && d < 14 && m.target.mode === 'sprint' && entityBurst(m)) speed = entitySpeed(m);
    if (d > 0.05) { dx /= d; dz /= d; const st = Math.min(d, speed * dt); m.pos.x += dx * st; m.pos.z += dz * st; collide(m.pos, m.radius); turnToward(m, Math.atan2(-dx, -dz), dt * 9); moved = true; }
  } else if (m.ventWatch) {   // it saw someone climb into a vent: go rip it open (or wait for the cooldown)
    const v = m.ventWatch; m.state = 'investigate';
    if (dist2(m.pos, v.face) < 1.3) { turnToward(m, Math.atan2(-(v.face.x - m.pos.x), -(v.face.z - m.pos.z)), dt * 8); m.watchT = (m.watchT || 0) + dt;
      if (m.ripCD <= 0) ripVent(m, v); else if (m.watchT > 14) { m.ventWatch = null; m.watchT = 0; } }
    else { m.watchT = 0; m.repathT -= dt; if (!m.goal || dist2(m.goal, v.front) > 0.5 || m.repathT <= 0 || !m.path.length) { m.goal = { x: v.front.x, z: v.front.z }; m.path = pathToPoint(m, m.goal); m.repathT = 1.2; } moved = followPath(m, speed * 0.95, dt); }
  } else {
    if (m.state === 'patrol') speed *= 0.72;
    else if (m.state === 'investigate') { speed *= 0.9; if (m.goal && dist2(m.pos, m.goal) < 7) { m.crouching = true; speed *= CONFIG.entityCrouchSpeed; } }   // creeps up on noises
    if (!m.goal) { m.goal = patrolGoal(m); m.state = 'patrol'; m.repathT = 0; }
    m.repathT -= dt; if (m.repathT <= 0 || !m.path.length) { m.path = pathToPoint(m, m.goal); m.repathT = 1.2; }
    moved = followPath(m, speed, dt);
    if (dist2(m.pos, m.goal) < 0.8) {
      if (m.state !== 'patrol' && m.ripCD <= 0) { const v = G.vents.find(v => !v.broken && dist2(v.front, m.pos) < 4.5); if (v && Math.random() < 0.45) m.ventWatch = v; }   // lost them near a vent? check it
      m.goal = null; m.path = []; if (m.state !== 'patrol') { m.state = 'patrol'; m.yaw += Math.PI * 0.6; } }
  }
  m.moving = moved;
  if (m.biteCD <= 0 && attackTarget(m, 'bite')) entityAttack(m, 'bite'); else if (!m.disguised && !mimicLight(m) && m.swipeCD <= 0 && attackTarget(m, 'swipe')) entityAttack(m, 'swipe');
}

/* =====================================================================
   ENTITY ABILITIES: dash or mimic, and the two attacks
   ===================================================================== */
export function entitySpeed(m) { if (m.ripT > 0) return 0; if (m.pounceT > 0 && !m.disguised) return CONFIG.pounceSpeed; if (m.disguised) return m.crouching ? CONFIG.crouchSpeed / CONFIG.entityCrouchSpeed : CONFIG.mimicSpeed;
  return (m.burstT > 0 ? CONFIG.entityBurstSpeed : CONFIG.monsterSpeed) * (m.cooldown > 0 ? 0.45 : 1) * (inTerror(m) ? CONFIG.terrorBoost : 1); }
/** a survivor is within the Entity's terror radius (where they get the heartbeat + red); not while it's disguised */
export const terrorRange = m => CONFIG.terrorRadius * (m.crouching ? CONFIG.entityCrouchRing : 1);   // crouching shrinks the warning ring
export function inTerror(m) { if (m.disguised || m.revealT > 0 || !G) return false;
  for (const s of G.survivors) if (s.alive && !s.inVent && dist2(s.pos, m.pos) < terrorRange(m)) return true; return false; }
function entityBurst(m) {
  if (m.ability !== 'dash' || m.disguised) return false;
  if (m.frozen || m.burstT > 0 || m.burstCD > 0 || m.cooldown > 0) return false;
  m.burstT = CONFIG.entityBurstTime; emit({ t: 'burst' }); return true;
}
function updateBurst(m, dt) {
  if (m.burstT > 0) { m.burstT -= dt; if (m.burstT <= 0) { m.burstT = 0; m.burstCD = CONFIG.entityBurstCooldown; } }
  else m.burstCD = Math.max(0, m.burstCD - dt);
}
function endBurst(m) { if (m.burstT > 0) { m.burstT = 0; m.burstCD = CONFIG.entityBurstCooldown; } }
function useAbility(m) { if (m.ability === 'mimic') toggleMimic(m); else entityBurst(m); }
function toggleMimic(m) {
  if (m.frozen || m.ripT > 0) return false;
  if (m.disguised) { m.disguised = false; m.revealT = CONFIG.revealTime; m.mimicCD = CONFIG.mimicCooldown; m.pounceT = CONFIG.pounceTime; emit({ t: 'reveal' }); return true; }
  if (m.mimicCD > 0 || m.revealT > 0) return false;
  // borrow the look of a living survivor (their armband color)
  const alive = G.survivors.filter(s => s.alive); const who = alive.length ? alive[Math.floor(G.evRng() * alive.length)] : (G.survivors[0] || { id: Math.floor(G.evRng() * 5) });
  m.disguised = true; m.look = who.id; endBurst(m); emit({ t: 'disguise', look: who.id }); return true;
}
function updateMimic(m, dt) { if (m.revealT > 0) m.revealT = Math.max(0, m.revealT - dt); if (!m.disguised && m.revealT <= 0) m.mimicCD = Math.max(0, m.mimicCD - dt); }
function attackTarget(m, type) {
  const range = type === 'bite' ? (m.disguised ? CONFIG.pounceRange : CONFIG.biteRange) : CONFIG.swipeRange, arc = type === 'bite' ? 0.45 : 0.0;   // swipe: a little more forgiving to the sides
  const fx = -Math.sin(m.yaw), fz = -Math.cos(m.yaw); let best = null, bd = 1e9;
  for (const s of G.survivors) { if (!s.alive || s.inVent || (s.costume && !m.human)) continue; const d = dist2(m.pos, s.pos); if (d > range) continue;   // bot Entity leaves costumed admins alone
    const dot = ((s.pos.x - m.pos.x) * fx + (s.pos.z - m.pos.z) * fz) / Math.max(d, 0.01); if (dot < arc && d > 0.7) continue;
    if (!los(m.pos.x, m.pos.z, s.pos.x, s.pos.z)) continue; if (d < bd) { bd = d; best = s; } }
  return best;
}
/* ---------- lag compensation (online) ----------
   The Entity player sees survivors where they were a moment ago (network delay +
   smoothing). The server keeps ~0.4 s of survivor positions and checks an attack
   against where they were at the moment the attacker saw them, capped at
   CONFIG.maxRewind so nobody gets hit from far around a corner. */
function recordHistory(W) {
  const h = W.hist || (W.hist = []);
  h.push({ el: W.elapsed, p: W.survivors.map(s => [s.pos.x, s.pos.z]) });
  while (h.length > 2 && W.elapsed - h[0].el > 0.45) h.shift();
}
/** survivor positions at server time `el` (interpolated between recorded ticks) */
function positionsAt(W, el) {
  const h = W.hist; if (!h || !h.length) return null;
  if (el <= h[0].el) return h[0].p;
  for (let i = h.length - 1; i > 0; i--) if (h[i - 1].el <= el) {
    const a = h[i - 1], b = h[i], k = b.el > a.el ? clamp((el - a.el) / (b.el - a.el), 0, 1) : 1;
    return a.p.map((pa, j) => [pa[0] + (b.p[j][0] - pa[0]) * k, pa[1] + (b.p[j][1] - pa[1]) * k]);
  }
  return h[h.length - 1].p;
}
/** run fn with survivors moved back to where the attacker saw them (alive/vent state stays current) */
function withRewind(viewEl, fn) {
  const W = G; if (!W.lagComp || !(viewEl > 0)) return fn();
  const back = clamp(W.elapsed - viewEl, 0, CONFIG.maxRewind); if (back < 0.005) return fn();
  const old = positionsAt(W, W.elapsed - back); if (!old) return fn();
  const saved = W.survivors.map(s => s.pos);
  W.survivors.forEach((s, j) => { if (old[j]) s.pos = { x: old[j][0], z: old[j][1] }; });
  try { return fn(); } finally { W.survivors.forEach((s, j) => { s.pos = saved[j]; }); }
}
function entityAttack(m, type, viewEl) {
  if (m.frozen || G.over || m.atkLock > 0 || m.ripT > 0) return false;
  if (type === 'swipe' && mimicLight(m)) return false;   // LAST LIGHT Mimic: its swipe became a flashlight (and 2 never pounces)
  if (m.disguised) {   // POUNCE: unveil and bite in one move, with extra reach
    if (m.biteCD > 0) return false;
    const s = m.human ? withRewind(viewEl, () => attackTarget(m, 'bite')) : attackTarget(m, 'bite');   // reach = pounceRange while disguised
    m.disguised = false; m.revealT = 0; m.mimicCD = CONFIG.mimicCooldown; m.pounceT = CONFIG.pounceTime; m.biteCD = CONFIG.biteCooldown;
    m.atkSide = -(m.atkSide || 1); emit({ t: 'reveal', pounce: true }); emit({ t: 'attack', type: 'bite', side: m.atkSide });
    if (s) { catchSurvivor(s); m.cooldown = CONFIG.catchRecover; m.pounceT = 0; }
    return true;
  }
  if (m.revealT > 0) return false;
  const key = type === 'bite' ? 'biteCD' : 'swipeCD'; if (m[key] > 0) return false;
  m[key] = type === 'bite' ? CONFIG.biteCooldown : CONFIG.swipeCooldown;           // cooldown applies on hit or miss
  m.atkSide = -(m.atkSide || 1);
  emit({ t: 'attack', type, side: m.atkSide });
  const s = m.human ? withRewind(viewEl, () => attackTarget(m, type)) : attackTarget(m, type);
  if (s) { catchSurvivor(s); endBurst(m); m.cooldown = CONFIG.catchRecover; }
  return true;
}
/** [F] a survivor shoves the survivor in front of them: they fall for a second (sacrifice your friends) */
function shove(a) {
  if (a.inVent || a.downT > 0 || a.pushCD > 0 || a.jumpT != null) return false;
  const fx = -Math.sin(a.yaw), fz = -Math.cos(a.yaw); let best = null, bd = 1e9;
  for (const s of G.survivors) { if (s === a || !s.alive || s.inVent) continue; const d = dist2(a.pos, s.pos); if (d > CONFIG.pushRange || d >= bd) continue;
    if (d > 0.3 && ((s.pos.x - a.pos.x) * fx + (s.pos.z - a.pos.z) * fz) / d < 0.3) continue;
    if (!los(a.pos.x, a.pos.z, s.pos.x, s.pos.z)) continue; best = s; bd = d; }
  a.pushCD = CONFIG.pushCooldown;                       // whiffing still costs the cooldown
  if (!best) { emit({ t: 'push', by: a.id, miss: true }); return false; }
  const dx = best.pos.x - a.pos.x, dz = best.pos.z - a.pos.z, d = Math.hypot(dx, dz) || 1;
  best.pos = { x: best.pos.x + dx / d * CONFIG.pushDist, z: best.pos.z + dz / d * CONFIG.pushDist }; collide(best.pos, best.radius);
  best.downT = CONFIG.pushDown; best.moving = false; best.mode = 'idle'; best.path = [];
  emit({ t: 'push', by: a.id, id: best.id, x: best.pos.x, z: best.pos.z });
  return true;
}
function catchSurvivor(s, cause) {
  if (!s.alive) return;
  if (s.inVent) exitVent(s);
  s.alive = false; s.path = []; s.moving = false; s.jumpT = null;
  const ts = fmt(CONFIG.roundTime - G.timeLeft); s.caughtAt = ts + (cause === 'smilers' ? ' (smilers)' : '');
  emit({ t: 'caught', id: s.id, cause: cause || 'entity', at: ts, x: s.pos.x, z: s.pos.z, yaw: s.yaw, mode: s.mode });
}

/* =====================================================================
   VENTS + SANITY (smilers)
   ===================================================================== */
function enterVent(s, vent) {
  s.inVent = vent; vent.occupant = s; s.mode = 'idle'; s.moving = false;
  s.pos = { ...vent.front }; s.yaw = vent.yawOut; s.pitch = -0.05;
  emit({ t: 'ventIn', id: s.id, v: vent.id });
  const m = G.monster; if (m && !m.human && !m.frozen && !s.costume && ((m.sees && m.target === s) || canSee(m, s))) m.ventWatch = vent;
}
function exitVent(s) {
  const vent = s.inVent; if (!vent) return;
  vent.occupant = null; s.inVent = null; s.ventCD = 1; s.pos = { ...vent.front }; s.yaw = vent.yawOut; s.pitch = 0;
  emit({ t: 'ventOut', id: s.id, v: vent.id, x: s.pos.x, z: s.pos.z });
}
function ripVent(m, v) {
  if (m.ripCD > 0 || m.frozen || v.broken || m.ripT > 0) return false;
  m.ripCD = CONFIG.ripCooldown; m.ripT = CONFIG.ripRoot; m.atkLock = CONFIG.ripAttackLock;
  m.yaw = Math.atan2(-(v.face.x - m.pos.x), -(v.face.z - m.pos.z));
  v.broken = true; v.ejectT = v.occupant ? CONFIG.ripEjectDelay : 0;
  emit({ t: 'rip', v: v.id });
  if (!m.human) m.ventWatch = null;
  return true;
}
function updateVentRips(dt) {
  for (const v of G.vents) {
    if (v.ejectT > 0) { v.ejectT -= dt; if (v.ejectT <= 0 && v.occupant) { const s = v.occupant; exitVent(s);
      s.pos = { x: v.front.x + v.nx * 0.35, z: v.front.z + v.nz * 0.35 }; collide(s.pos, s.radius); s.ventCD = 3;
      emit({ t: 'eject', id: s.id, v: v.id, x: s.pos.x, z: s.pos.z });
      if (!s.human) { s.state = 'flee'; s.fleeT = 5; s.think = 0; s.recover = false; } } }
  }
}
function updateSanity(dt) {
  if (lateRound() && !G.lateScaled) {   // lights turn red: the vent meter shrinks to 5 s; everyone keeps the same fraction filled
    G.lateScaled = true; const k = ventLimits().k; for (const s of G.survivors) s.sanity *= k; }
  for (const s of G.survivors) {
    s.ventCD = Math.max(0, (s.ventCD || 0) - dt);
    if (s.inVent) s.sanity += dt; else s.sanity = Math.max(0, s.sanity - dt * CONFIG.sanityRecover);
    if (!s.alive || !s.inVent) continue;
    const L = ventLimits();
    if (!s.human) { if (s.sanity >= L.death) catchSurvivor(s, 'smilers'); continue; }
    // a real player gets the smiler jumpscare first, then dies
    if (s.jumpT == null && s.sanity >= L.death) { s.jumpT = 0; emit({ t: 'smilers', id: s.id }); }
    else if (s.jumpT != null) { s.jumpT += dt; if (s.jumpT > 1.15) catchSurvivor(s, 'smilers'); }
  }
}

/* =====================================================================
   BLACKOUTS (seeded: the same for everyone in the room)
   ===================================================================== */
function updateBlackouts(dt) {
  if (G.monster.frozen) return;
  G.nextBlackout -= dt;
  const R = G.boRng;
  if (G.nextBlackout <= 0) { G.nextBlackout = CONFIG.blackoutMin + R() * (CONFIG.blackoutMax - CONFIG.blackoutMin);
    if (G.blackouts.length < (MAP.N >= 20 ? 2 : 1)) { const S = MAP.S, c = Math.floor(R() * MAP.N * MAP.N);
      const b = { x: (c % MAP.N + 0.5) * S, z: (((c / MAP.N) | 0) + 0.5) * S, r: CONFIG.blackoutRadius * S * (0.8 + R() * 0.4), t: 0, dur: 1.4 + CONFIG.blackoutDur[0] + R() * (CONFIG.blackoutDur[1] - CONFIG.blackoutDur[0]) };
      G.blackouts.push(b); emit({ t: 'power', x: b.x, z: b.z }); } }
  for (const b of G.blackouts) { const was = b.t < b.dur; b.t += dt; if (was && b.t >= b.dur) emit({ t: 'power', x: b.x, z: b.z, back: true }); }
  G.blackouts = G.blackouts.filter(b => b.t < b.dur + 0.9);
}

/* =====================================================================
   NETWORK SNAPSHOT (server -> clients, ~20 times a second)
   ===================================================================== */
const r2 = v => Math.round(v * 100) / 100;
export function snapshot(W) {
  const m = W.monster;
  return {
    tl: r2(W.timeLeft), el: r2(W.elapsed),
    s: W.survivors.map(s => [s.id, r2(s.pos.x), r2(s.pos.z), r2(s.yaw), r2(s.pitch), s.mode, s.moving ? 1 : 0, s.crouching ? 1 : 0, r2(s.leanOff || 0), s.alive ? 1 : 0,
      s.inVent ? s.inVent.id : -1, r2(s.stamina), s.exhausted ? 1 : 0, r2(s.sanity), r2(s.exhaustT || 0), r2(s.lean || 0), r2(s.lateVent == null ? CONFIG.lateVentTime : s.lateVent), r2(s.downT || 0), r2(s.pushCD || 0), r2(s.campT || 0), r2(s.campPingT || 0), s.pinWall ? 1 : 0, s.flashOn ? 1 : 0, r2(s.battery == null ? -1 : s.battery), s.alive ? (s.costume || 0) : 0, s.admin ? 1 : 0]),
    m: { x: r2(m.pos.x), z: r2(m.pos.z), yaw: r2(m.yaw), pitch: r2(m.pitch), lean: r2(m.lean || 0), leanOff: r2(m.leanOff || 0), mode: m.mode, moving: m.moving ? 1 : 0, crouching: m.crouching ? 1 : 0, state: m.state,
      disguised: m.disguised ? 1 : 0, look: m.look, revealT: r2(m.revealT), burstT: r2(m.burstT), burstCD: r2(m.burstCD), mimicCD: r2(m.mimicCD), biteCD: r2(m.biteCD),
      swipeCD: r2(m.swipeCD), pounceT: r2(m.pounceT || 0), ripCD: r2(m.ripCD), ripT: r2(m.ripT), cooldown: r2(m.cooldown), atkLock: r2(m.atkLock), frozen: m.frozen ? 1 : 0, ability: m.ability, fl: m.flashOn ? 1 : 0, bat: r2(m.battery == null ? -1 : m.battery), seen: m.seen },
    wt: W.watcher ? [r2(W.watcher.pos.x), r2(W.watcher.pos.z), r2(W.watcher.yaw), ['idle', 'move', 'pin', 'gone'].indexOf(W.watcher.state), W.watcher.victim] : null,
    b: W.blackouts.map(b => [r2(b.x), r2(b.z), r2(b.r), r2(b.t), r2(b.dur)]), ad: r2(W.allDarkT || 0), br: W.breaker ? [r2(W.breaker.cd), r2(W.breaker.levers[0].downT), r2(W.breaker.levers[1].downT), r2(W.pingT || 0)] : null,
  };
}

/** internals, for tests and the ?debug console only */
export const DEBUG = { catchSurvivor, toggleMimic, entityAttack, ripVent, enterVent, exitVent, perceive, updateBotSurvivor, updateMonsterBot, useAbility, attackTarget, entityBurst };
