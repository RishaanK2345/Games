// Hotline Night City: 1v1 online server.
//
// One room = two players, joined by a 4-letter code. The server runs the match:
//   lobby -> both ready -> rounds (countdown, fight, round end) -> first to ROUNDS_TO_WIN -> match end -> ready again for a rematch.
// It owns everyone's health, so a client cannot simply decide the other player is dead: hits are reported by the
// shooter, capped and rate limited here, and the new health goes out to both. Movement, shots, grenades and doors
// are just passed along to the other player so their screen can show them.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 8080;
const RULES = {
  roundsToWin: 3,        // best of 5
  hp: 8,                 // same health as the solo game
  medkits: 1,            // per player, per round
  heal: 2,               // health a medkit gives back
  countdown: 3,          // seconds frozen before each round
  roundPause: 3,         // seconds between a round ending and the next one starting
  maxHit: 8,             // the most damage one reported hit can do (a one-shot weapon)
  damagePerSecond: 40,   // the most damage one player can report per second; anything past that is ignored
};
const LIMITS = { maxPayload: 4096, messagesPerSecond: 120, nameLength: 16 };
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // no I or O, so codes are easy to read out

const rooms = new Map();   // code -> room

const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const both = (room, msg) => room.players.forEach(p => send(p, msg));
const other = (room, i) => room.players[1 - i];
const cleanName = s => String(s || '').replace(/[^\w \-.']/g, '').trim().slice(0, LIMITS.nameLength) || 'Medic';

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
}

function roomInfo(room) {
  room.players.forEach((p, i) => send(p, { t: 'room', code: room.code, you: i, names: room.names, ready: room.ready, phase: room.phase, scores: room.scores }));
}

function clearTimers(room) { for (const t of room.timers) clearTimeout(t); room.timers = []; }
function later(room, seconds, fn) { room.timers.push(setTimeout(fn, seconds * 1000)); }

function startMatch(room) {
  room.scores = [0, 0]; room.round = 0;
  startRound(room);
}

function startRound(room) {
  clearTimers(room);
  room.round++;
  room.hp = [RULES.hp, RULES.hp]; room.medkits = [RULES.medkits, RULES.medkits];
  room.budget = [RULES.damagePerSecond, RULES.damagePerSecond]; room.budgetAt = Date.now();
  room.phase = 'countdown';
  const seed = Math.floor(Math.random() * 2 ** 31);
  const leftPlayer = room.round % 2 === 1 ? 0 : 1;          // swap ends every round
  room.players.forEach((p, i) => send(p, { t: 'round', round: room.round, seed, side: i === leftPlayer ? 0 : 1, scores: room.scores,
                                           hp: room.hp, countdown: RULES.countdown, names: room.names, you: i, toWin: RULES.roundsToWin }));
  later(room, RULES.countdown, () => { room.phase = 'fight'; both(room, { t: 'fight' }); });
}

function endRound(room, winner) {
  if (room.phase !== 'fight') return;
  room.phase = 'roundEnd';
  room.scores[winner]++;
  const matchOver = room.scores[winner] >= RULES.roundsToWin;
  both(room, { t: 'roundEnd', winner, scores: room.scores, matchOver });
  if (matchOver) {
    later(room, RULES.roundPause, () => {
      room.phase = 'matchEnd'; room.ready = [false, false];
      both(room, { t: 'matchEnd', winner, scores: room.scores });
      roomInfo(room);
    });
  } else later(room, RULES.roundPause, () => startRound(room));
}

/** Damage budget: refills at damagePerSecond, so a modified client cannot report a thousand hits at once. */
function spend(room, i, dmg) {
  const now = Date.now(), dt = (now - room.budgetAt) / 1000;
  room.budgetAt = now;
  room.budget = room.budget.map(b => Math.min(RULES.damagePerSecond, b + dt * RULES.damagePerSecond));
  if (room.budget[i] < dmg) return false;
  room.budget[i] -= dmg; return true;
}

function damage(room, from, target, dmg) {
  if (room.phase !== 'fight' || room.hp[target] <= 0) return;
  dmg = Math.max(1, Math.min(RULES.maxHit, Math.round(+dmg || 0)));
  if (!spend(room, from, dmg)) return;
  room.hp[target] = Math.max(0, room.hp[target] - dmg);
  both(room, { t: 'hp', hp: room.hp, target, by: from, dmg });
  if (room.hp[target] <= 0) endRound(room, 1 - target);
}

function leave(ws) {
  const room = ws.room; if (!room) return;
  const i = room.players.indexOf(ws);
  ws.room = null;
  if (i < 0) return;
  room.players[i] = null; room.names[i] = null; room.ready[i] = false;
  clearTimers(room);
  const left = room.players.find(p => p);
  if (!left) { rooms.delete(room.code); return; }
  // the one still here keeps the room and its code, back in the lobby, waiting for someone new
  const j = room.players.indexOf(left);
  if (j === 1) { room.players = [left, null]; room.names = [room.names[1], null]; room.ready = [false, false]; }
  room.phase = 'lobby'; room.scores = [0, 0]; room.ready = [false, false];
  send(left, { t: 'left' });
  roomInfo(room);
}

function onMessage(ws, msg) {
  const room = ws.room, i = room ? room.players.indexOf(ws) : -1;
  switch (msg.t) {
    case 'create': {
      if (room) leave(ws);
      const r = { code: newCode(), players: [ws, null], names: [cleanName(msg.name), null], ready: [false, false], phase: 'lobby',
                  scores: [0, 0], round: 0, hp: [RULES.hp, RULES.hp], medkits: [0, 0], timers: [], budget: [0, 0], budgetAt: Date.now() };
      rooms.set(r.code, r); ws.room = r;
      roomInfo(r); return;
    }
    case 'join': {
      const r = rooms.get(String(msg.code || '').toUpperCase().trim());
      if (!r) { send(ws, { t: 'error', msg: 'No room with that code' }); return; }
      if (r.players.every(p => p)) { send(ws, { t: 'error', msg: 'That room is full' }); return; }
      if (room) leave(ws);
      const slot = r.players[0] ? 1 : 0;
      r.players[slot] = ws; r.names[slot] = cleanName(msg.name); r.ready = [false, false]; r.phase = 'lobby';
      ws.room = r;
      roomInfo(r); return;
    }
    case 'leave': leave(ws); send(ws, { t: 'bye' }); return;
  }
  if (!room || i < 0) return;
  switch (msg.t) {
    case 'ready':                                          // in the lobby, or after a match for a rematch
      if (room.phase !== 'lobby' && room.phase !== 'matchEnd') return;
      room.ready[i] = !!msg.on;
      roomInfo(room);
      if (room.players.every(p => p) && room.ready.every(Boolean)) startMatch(room);
      return;
    case 'hit':                                            // the shooter says they hit: self = their own grenade caught them
      damage(room, i, msg.self ? i : 1 - i, msg.dmg); return;
    case 'heal':
      if (room.phase !== 'fight' || room.medkits[i] <= 0 || room.hp[i] <= 0 || room.hp[i] >= RULES.hp) return;
      room.medkits[i]--; room.hp[i] = Math.min(RULES.hp, room.hp[i] + RULES.heal);
      both(room, { t: 'hp', hp: room.hp, target: i, by: i, dmg: -RULES.heal });
      return;
    // everything else is only shown on the other player's screen: movement, shots, grenades, doors, swings
    case 's': case 'fire': case 'gren': case 'door': case 'swing':
      if (room.phase === 'countdown' || room.phase === 'fight' || room.phase === 'roundEnd') send(other(room, i), { ...msg, from: i });
      return;
  }
}

const server = http.createServer((req, res) => {          // a plain page, so Render's health check (and a browser) gets an answer
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  res.end('Hotline Night City 1v1 server. Rooms open: ' + rooms.size + '\n');
});
const wss = new WebSocketServer({ server, maxPayload: LIMITS.maxPayload });

wss.on('connection', ws => {
  ws.alive = true; ws.room = null; ws.count = 0; ws.countAt = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', data => {
    const now = Date.now();                                 // flood guard
    if (now - ws.countAt > 1000) { ws.countAt = now; ws.count = 0; }
    if (++ws.count > LIMITS.messagesPerSecond) return;
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg && typeof msg.t === 'string') onMessage(ws, msg);
  });
  ws.on('close', () => leave(ws));
  send(ws, { t: 'hello' });
});

// drop connections that stopped answering (closed laptop, lost wifi), and keep proxies from timing out idle sockets
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log('1v1 server listening on', PORT));
export { server, wss, rooms, RULES };
