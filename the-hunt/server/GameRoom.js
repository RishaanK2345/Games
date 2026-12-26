// One Level 0 room: the lobby (names, ready, host controls) and, once everyone
// is ready, the round itself. The round runs on shared/sim.js, the same file
// the browser uses offline, so the rules can never drift apart.
import { Room } from '@colyseus/core';
import { createRound, step, snapshot, pickEntity, roundSeed, addSurvivor } from '../shared/sim.js';
import { botNames, cleanName, GAME_VERSION } from '../shared/roster.js';
import { anomalySetting } from '../shared/anomalies.js';
import { checkAdmin } from './admin.js';

const TICK = 1 / 30;          // simulation rate (30 times a second)
const SNAP_EVERY = 0.05;      // positions to clients 20 times a second
export const ACTIVE = new Map();     // room code -> room (one room per code)

export class GameRoom extends Room {
  maxClients = 7;   // 6 players, plus room for an admin

  onCreate(o) {
    const code = String(o.code || '').replace(/\D/g, '').slice(0, 9);
    if (!code) throw new Error('Missing room code');
    if (ACTIVE.has(code)) throw new Error('That room is full');   // the existing room with this code is full
    ACTIVE.set(code, this); this.code = code;
    this.phase = 'lobby';
    this.humans = [];         // [{sid, name, ready, host}] in join order
    this.watchers = [];       // [{sid, name}] admins watching (joined mid-round, or the lobby was full)
    this.mids = [];           // survivors added mid-round (admins who jumped in): [{id,name,pid,admin,pos,yaw}]
    this.kicked = new Map();  // name -> when the host kicked them (they can't rejoin for a minute)
    this.settings = { size: [16, 20].includes(+o.size) ? +o.size : 16, anomalies: anomalySetting(o.anomalies), bots: true, entity: 'random', public: false };   // private by default: you need the code
    this.countdown = -1; this.W = null; this.snapT = 0; this.round = 0; this.lastEntity = null;

    const host = c => this.humans.find(h => h.sid === c.sessionId && h.host);
    this.onMessage('ready', (c, on) => { const h = this.humans.find(h => h.sid === c.sessionId); if (h && this.phase === 'lobby') { h.ready = !!on; this.sendLobby(); } });
    this.onMessage('entity', (c, key) => { if (!host(c) || this.phase !== 'lobby') return;
      const k = this.slots().some(q => q.key === key) ? key : 'random'; if (k === this.settings.entity) return;
      this.settings.entity = k; this.unreadyAll(); this.sendLobby(); });
    this.onMessage('bots', (c, on) => { if (!host(c) || this.phase !== 'lobby') return;
      this.settings.bots = !!on; if (!this.settings.bots && String(this.settings.entity).startsWith('bot:')) this.settings.entity = 'random';
      this.unreadyAll(); this.sendLobby(); });
    this.onMessage('visibility', (c, pub) => { if (!host(c) || this.phase !== 'lobby') return; this.settings.public = !!pub; this.sendLobby(); });
    this.onMessage('kick', (c, sid) => {   // the host can remove a player from the lobby (not once a round has started)
      if (!host(c) || this.phase !== 'lobby' || sid === c.sessionId) return;
      const t = this.clients.find(x => x.sessionId === sid); if (!t || (t.userData && t.userData.admin)) return;   // the admin can't be kicked
      const h = this.humans.find(h => h.sid === sid); if (h) this.kicked.set(h.name, Date.now());
      t.leave(4001);   // 4001 = kicked (the client shows a message)
    });
    this.onMessage('hello', c => { this.sendLobby();   // a client is listening now: (re)send the lobby
      if (this.phase === 'playing' && this.lastOpts && (this.watchers.some(w => w.sid === c.sessionId) || this.mids.some(m => m.pid === c.sessionId))) {   // an admin who joined mid-round: send them the round (with everyone added since)
        c.send('start', { ...this.lastOpts, mid: this.mids }); c.send('s', snapshot(this.W)); } });
    this.onMessage('anomalies', (c, v) => { const a = anomalySetting(v); if (!host(c) || this.phase !== 'lobby' || this.settings.anomalies === a) return;
      this.settings.anomalies = a; this.unreadyAll(); this.sendLobby(); });
    // in a round: the latest input per player, and one-off actions (E, attacks, ability)
    this.onMessage('input', (c, inp) => { const a = this.agentOf(c); if (a && inp && typeof inp === 'object') a.input = inp; });
    this.onMessage('act', (c, act) => { const a = this.agentOf(c); if (a && act && a.actions.length < 8) a.actions.push(act); });

    this.setSimulationInterval(ms => this.tick(ms / 1000), TICK * 1000);
  }

  async onAuth(c, o) {   // an admin key gets you in anywhere; it's checked here so a wrong one never joins
    if (o && o.admin) { if (!(await checkAdmin(o.admin))) throw new Error('Wrong admin key'); c.userData = { admin: true }; }
    return true;
  }
  onJoin(c, o) {
    if ((o && o.v) !== GAME_VERSION) throw new Error('VERSION: the game was updated, refresh the page');
    const admin = !!(c.userData && c.userData.admin);
    if (admin) {   // shows up as ADMIN, like any other player
      if (this.phase === 'playing' && o && o.mid && this.W && !this.W.over && this.humans.length < 6) {   // jump into the round in progress as a survivor
        const a = addSurvivor(this.W, { name: 'ADMIN', pid: c.sessionId, admin: true });
        const m = { id: a.id, name: a.name, pid: a.pid, admin: true, pos: { x: a.pos.x, z: a.pos.z }, yaw: a.yaw };
        this.mids.push(m); this.humans.push({ sid: c.sessionId, name: 'ADMIN', ready: false, host: this.humans.length === 0, admin: true });
        this.broadcast('ev', [{ t: 'joined', ...m }], { except: c });   // everyone else adds them; they get the round on 'hello'
        this.sendLobby(); return;
      }
      if (this.phase === 'lobby' && this.humans.length < 6) this.humans.push({ sid: c.sessionId, name: 'ADMIN', ready: false, host: this.humans.length === 0, admin: true });
      else { this.watchers.push({ sid: c.sessionId, name: 'ADMIN' });
}
      this.sendLobby(); return;
    }
    if (this.phase !== 'lobby') throw new Error('A round is already in progress in this room');
    if (this.humans.length >= 6) throw new Error('That room is full');
    const name = cleanName(o && o.name), kt = this.kicked.get(name);
    if (kt && Date.now() - kt < 60000) throw new Error('You were kicked from this room. Try again in a minute.');
    this.humans.push({ sid: c.sessionId, name: this.uniqueName(name), ready: false, host: this.humans.length === 0 });
    this.sendLobby();
  }
  seatWatchers() {   // between rounds, watching admins take any free slot
    while (this.phase === 'lobby' && this.watchers.length && this.humans.length < 6) { const w = this.watchers.shift();
      this.humans.push({ sid: w.sid, name: w.name, ready: false, host: this.humans.length === 0, admin: true }); }
  }

  onLeave(c) {
    const wi = this.watchers.findIndex(w => w.sid === c.sessionId); if (wi >= 0) { this.watchers.splice(wi, 1); return; }
    const i = this.humans.findIndex(h => h.sid === c.sessionId); if (i < 0) return;
    const [h] = this.humans.splice(i, 1);
    if (h.host && this.humans.length) this.humans[0].host = true;   // next player in becomes host
    if (this.settings.entity === h.sid) this.settings.entity = 'random';
    // mid-round: a bot takes over their character so the round can finish
    const a = this.agentOf(c);
    if (a && this.W && !this.W.over) { a.human = false; a.pid = null; a.input = null; a.actions = []; a.path = []; a.think = 0; a.state = a.isMonster ? 'patrol' : 'wander';
      this.broadcast('ev', [{ t: 'left', id: a.id, name: h.name }]); }
    this.seatWatchers(); this.sendLobby();
  }

  onDispose() { if (ACTIVE.get(this.code) === this) ACTIVE.delete(this.code); }

  /* ---------- lobby ---------- */
  slots() {   // humans in join order, then bots to fill 6 (if AI is on)
    const out = this.humans.map(h => ({ key: h.sid, name: h.name, host: h.host, ready: h.ready, bot: false, ...(h.admin ? { admin: true } : {}) }));
    if (this.settings.bots) botNames(this.code, this.humans.map(h => h.name)).slice(0, 6 - out.length)
      .forEach((n, i) => out.push({ key: 'bot:' + i, name: n, host: false, ready: true, bot: true }));
    return out;
  }
  unreadyAll() { for (const h of this.humans) h.ready = false; this.countdown = -1; }
  /** two players can't share a name: the second 'Wanderer' becomes 'Wanderer 2' */
  uniqueName(base) {
    const taken = n => this.humans.some(h => h.name.toLowerCase() === n.toLowerCase());
    let name = base;
    for (let i = 2; taken(name); i++) name = base.slice(0, 15 - String(i).length) + ' ' + i;
    return name;
  }
  sendLobby() {
    const players = this.slots(), e = players.findIndex(q => q.key === this.settings.entity);
    this.broadcast('lobby', { code: this.code, public: this.settings.public, size: this.settings.size, anomalies: this.settings.anomalies, bots: this.settings.bots,
      entity: e, countdown: this.countdown < 0 ? -1 : Math.ceil(this.countdown), players, watchers: this.watchers.map(w => w.sid) });
  }
  startRound() {
    const players = this.slots();
    const roster = players.map(q => ({ name: q.name, human: !q.bot, pid: q.bot ? null : q.key, ...(q.admin ? { admin: true } : {}) }));
    const chosen = players.findIndex(q => q.key === this.settings.entity);
    this.round++; const seed = roundSeed(this.code, this.round);
    const entity = pickEntity(seed, roster.length, chosen, players.findIndex(q => q.key === this.lastEntity));
    this.lastEntity = players[entity] ? players[entity].key : null;
    const opts = { seed, size: this.settings.size, anomalies: this.settings.anomalies, roster, entity };
    this.W = createRound(opts); this.W.lagComp = true; this.phase = 'playing'; this.countdown = -1; this.snapT = 0; this.lastOpts = opts; this.mids = [];
    this.broadcast('start', opts);   // every client builds the identical round from these options
  }
  agentOf(c) { if (!this.W || this.phase !== 'playing') return null; const W = this.W; return [W.monster, ...W.survivors].find(a => a.pid === c.sessionId) || null; }

  /* ---------- 30 Hz ---------- */
  tick(dt) {
    if (this.phase === 'lobby') {
      const all = this.humans.length > 0 && this.humans.every(h => h.ready);
      if (all && this.countdown < 0) { this.countdown = 3; this.sendLobby(); }
      else if (!all && this.countdown >= 0) { this.countdown = -1; this.sendLobby(); }
      else if (this.countdown >= 0) { const before = Math.ceil(this.countdown); this.countdown -= dt;
        if (this.countdown <= 0) this.startRound(); else if (Math.ceil(this.countdown) !== before) this.sendLobby(); }
      return;
    }
    const W = this.W; if (!W) return;
    step(W, TICK);
    if (W.events.length) { this.broadcast('ev', W.events.splice(0)); }
    for (const a of [W.monster, ...W.survivors]) if (a.human && a.corrected) {   // moved too fast or through a wall: put them back
      a.corrected = false; const c = this.clients.find(c => c.sessionId === a.pid); if (c) c.send('fix', { x: a.pos.x, z: a.pos.z }); }
    this.snapT -= TICK; if (this.snapT <= 0) { this.snapT = SNAP_EVERY; this.broadcast('s', snapshot(W)); }
    if (W.over) { this.broadcast('s', snapshot(W)); this.phase = 'lobby'; this.W = null; this.unreadyAll(); this.seatWatchers(); this.sendLobby(); }
  }
}

