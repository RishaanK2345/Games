// Chip Stack: online poker chips for when you have real cards but no chips.
// One web service: serves the page and runs the rooms over a WebSocket.
// Each room = one table (up to 10 seats), joined with a 4-letter code.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as E from './engine.js';

const PORT = process.env.PORT || 8080;
const DIR = path.dirname(fileURLToPath(import.meta.url));
const LIMITS = { maxPayload: 4096, messagesPerSecond: 30, nameLength: 14 };
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000; // empty rooms are deleted after 3 hours

const rooms = new Map(); // code -> room

const cleanName = s => String(s || '').replace(/[^\w \-.'!?]/g, '').trim().slice(0, LIMITS.nameLength);
const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
}

function makePlayer(room, name, local = false) {
  const p = E.newPlayer(name, room.game.settings.startStack);
  p.token = crypto.randomBytes(12).toString('hex');
  p.ws = null;
  p.local = local; // no device: the host acts for them
  return p;
}

function nameTaken(room, name) {
  return room.game.seats.some(p => p && p.name.toLowerCase() === name.toLowerCase());
}

function hostSeat(room) {
  return room.game.seats.findIndex(p => p && p.token === room.hostToken);
}

function publicState(room, forSeat) {
  const v = E.view(room.game, {
    code: room.code, you: forSeat, host: hostSeat(room),
    connected: p => !!(p.ws && p.ws.readyState === 1),
  });
  v.requests = room.requests || [];
  return v;
}

function broadcast(room) {
  room.lastActive = Date.now();
  room.game.seats.forEach((p, i) => { if (p && p.ws) send(p.ws, { t: 'state', state: publicState(room, i) }); });
}

function seatOf(room, ws) {
  return room.game.seats.findIndex(p => p && p.ws === ws);
}

function bindSeat(room, seat, ws) {
  const p = room.game.seats[seat];
  if (p.ws && p.ws !== ws) send(p.ws, { t: 'kicked', reason: 'You opened this table somewhere else.' });
  p.ws = ws;
  ws.room = room;
  send(ws, { t: 'joined', code: room.code, token: p.token, seat });
}

// ---------- message handlers ----------

function handleCreate(ws, m) {
  const name = cleanName(m.name);
  if (!name) return 'Enter a name.';
  const code = newCode();
  const room = { code, game: E.newGame(m.settings || {}), hostToken: null, lastActive: Date.now() };
  const p = makePlayer(room, name);
  room.hostToken = p.token;
  const seat = E.seatPlayer(room.game, p);
  rooms.set(code, room);
  E.addLog(room.game, `${name} opened table ${code}`);
  bindSeat(room, seat, ws);
  broadcast(room);
  return null;
}

function handleJoin(ws, m) {
  const code = String(m.code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return 'No table with that code. Check it, or the server may have restarted.';
  const g = room.game;
  // Rejoin with the saved token (refresh, wifi drop, laptop sleep).
  if (m.token) {
    const seat = g.seats.findIndex(p => p && p.token === m.token);
    if (seat >= 0) { bindSeat(room, seat, ws); broadcast(room); return null; }
  }
  const name = cleanName(m.name);
  if (!name) return 'Enter a name.';
  // Same name as a disconnected player: treat it as them coming back on a new device.
  const same = g.seats.findIndex(p => p && p.name.toLowerCase() === name.toLowerCase());
  if (same >= 0) {
    const p = g.seats[same];
    if (p.ws && p.ws.readyState === 1) return 'That name is taken at this table.';
    if (p.local) return 'That name is taken at this table.';
    bindSeat(room, same, ws);
    E.addLog(g, `${name} reconnected`);
    broadcast(room);
    return null;
  }
  const p = makePlayer(room, name);
  const seat = E.seatPlayer(g, p);
  if (seat < 0) return 'Table is full (10 players max).';
  E.addLog(g, `${name} sat down${g.hand && g.hand.status !== 'done' ? ' (plays from next hand)' : ''}`);
  bindSeat(room, seat, ws);
  broadcast(room);
  return null;
}

function handleInRoom(ws, m) {
  const room = ws.room;
  if (!room || !rooms.has(room.code)) return 'Not at a table.';
  const g = room.game;
  const me = seatOf(room, ws);
  if (me < 0) return 'You are not seated.';
  const isHost = g.seats[me].token === room.hostToken;
  const hostOnly = () => (isHost ? null : 'Only the host can do that.');
  const seatArg = () => {
    const s = Math.floor(Number(m.seat));
    return s >= 0 && s < E.MAX_SEATS && g.seats[s] ? s : -1;
  };
  let err = null;

  switch (m.t) {
    case 'action': {
      let seat = me;
      if (m.seat !== undefined && m.seat !== me) {
        // Host can act for anyone: players without a device, or someone whose laptop died.
        if (!isHost) return 'You can only act for yourself.';
        seat = seatArg();
        if (seat < 0) return 'Empty seat.';
      }
      err = E.act(g, seat, m.type, m.amount);
      break;
    }
    case 'sitout': {
      const seat = m.seat !== undefined && isHost ? seatArg() : me;
      if (seat < 0) return 'Empty seat.';
      const p = g.seats[seat];
      p.sittingOut = !!m.value;
      E.addLog(g, `${p.name} ${p.sittingOut ? 'is sitting out' : 'is back in'}${p.inHand && g.hand.status !== 'done' ? ' (from next hand)' : ''}`);
      break;
    }
    case 'leave': {
      const p = g.seats[me];
      E.addLog(g, `${p.name} left the table`);
      E.removePlayer(g, me);
      p.ws = null;
      ws.room = null;
      if (isHost) passHost(room);
      send(ws, { t: 'left' });
      break;
    }
    case 'loanRequest': {
      // Ask another player for chips. They (or the host, if they have no device) accept or decline.
      const lender = seatArg();
      if (lender < 0 || lender === me) return 'Pick who to borrow from.';
      const amount = Math.floor(Number(m.amount));
      if (!(amount > 0)) return 'Enter an amount.';
      room.requests = room.requests || [];
      if (room.requests.length > 20) return 'Too many open requests.';
      room.requests.push({ id: crypto.randomBytes(4).toString('hex'), lender: g.seats[lender].name, borrower: g.seats[me].name, amount });
      E.addLog(g, `${g.seats[me].name} asked ${g.seats[lender].name} for a loan of ${amount}`);
      break;
    }
    case 'loanAnswer': {
      const reqs = room.requests || [];
      const r = reqs.find(x => x.id === m.id);
      if (!r) return 'That request is gone.';
      const lenderSeat = g.seats.findIndex(p => p && p.name === r.lender);
      const borrowerSeat = g.seats.findIndex(p => p && p.name === r.borrower);
      const lp = g.seats[lenderSeat];
      const mine = lenderSeat === me;
      const hostCanAnswer = isHost && lp && (lp.local || !(lp.ws && lp.ws.readyState === 1));
      const isBorrower = borrowerSeat === me;
      if (!mine && !hostCanAnswer && !(isBorrower && !m.accept)) return 'Only the lender can answer that.';
      if (m.accept) {
        if (lenderSeat < 0 || borrowerSeat < 0) { room.requests = reqs.filter(x => x !== r); err = 'That player left.'; break; }
        err = E.loan(g, lenderSeat, borrowerSeat, r.amount);
        if (err) break;
      } else {
        E.addLog(g, isBorrower ? `${r.borrower} cancelled the loan request` : `${r.lender} said no to lending ${r.borrower} ${r.amount}`);
      }
      room.requests = reqs.filter(x => x !== r);
      break;
    }
    case 'repay': {
      const seat = m.seat !== undefined && isHost ? seatArg() : me;
      if (seat < 0) return 'Empty seat.';
      err = E.repay(g, seat, String(m.lender || ''), m.amount);
      break;
    }
    case 'hostLoan': {
      err = hostOnly(); if (err) break;
      err = E.loan(g, Math.floor(Number(m.from)), Math.floor(Number(m.to)), m.amount);
      break;
    }
    case 'start': err = hostOnly() || E.startHand(g); break;
    case 'award': err = hostOnly() || E.award(g, Number(m.pot), m.winners); break;
    case 'undo': err = hostOnly() || E.undo(g); break;
    case 'kick': {
      err = hostOnly(); if (err) break;
      const s = seatArg(); if (s < 0 || s === me) return 'Pick another player.';
      const p = g.seats[s];
      E.addLog(g, `${p.name} was removed by the host`);
      E.removePlayer(g, s);
      if (p.ws) { send(p.ws, { t: 'kicked', reason: 'The host removed you from the table.' }); p.ws.room = null; p.ws = null; }
      break;
    }
    case 'setStack': {
      err = hostOnly(); if (err) break;
      const s = seatArg(); if (s < 0) return 'Empty seat.';
      err = E.setStack(g, s, m.stack);
      break;
    }
    case 'rebuy': {
      err = hostOnly(); if (err) break;
      const s = seatArg(); if (s < 0) return 'Empty seat.';
      err = E.setStack(g, s, g.seats[s].stack + g.settings.startStack);
      break;
    }
    case 'addLocal': {
      err = hostOnly(); if (err) break;
      const name = cleanName(m.name);
      if (!name) return 'Enter a name.';
      if (nameTaken(room, name)) return 'That name is taken at this table.';
      const seat = E.seatPlayer(g, makePlayer(room, name, true));
      if (seat < 0) return 'Table is full (10 players max).';
      E.addLog(g, `${name} sat down (no device, host plays for them)`);
      break;
    }
    case 'settings': {
      err = hostOnly(); if (err) break;
      const s = E.newGame(m.settings || {}).settings;
      g.settings = s;
      const b = E.blindsFor(g);
      E.addLog(g, `Settings: start ${s.startStack}, blinds ${b.sb}/${b.bb}, level ${s.levelMinutes ? s.levelMinutes + ' min' : 'off'}`);
      break;
    }
    case 'level': {
      err = hostOnly(); if (err) break;
      E.setLevel(g, g.level + (Number(m.delta) > 0 ? 1 : -1));
      break;
    }
    case 'clock': {
      err = hostOnly(); if (err) break;
      if (m.run) E.startClock(g); else E.pauseClock(g);
      E.addLog(g, `Blind clock ${m.run ? 'running' : 'paused'}`);
      break;
    }
    case 'makeHost': {
      err = hostOnly(); if (err) break;
      const s = seatArg(); if (s < 0 || g.seats[s].local) return 'Pick a player with a device.';
      room.hostToken = g.seats[s].token;
      E.addLog(g, `${g.seats[s].name} is now the host`);
      break;
    }
    default: return 'Unknown message.';
  }
  if (!err) broadcast(room);
  return err;
}

function passHost(room) {
  const g = room.game;
  const next = g.seats.find(p => p && !p.local && p.ws && p.ws.readyState === 1)
    || g.seats.find(p => p && !p.local);
  if (next) {
    room.hostToken = next.token;
    E.addLog(g, `${next.name} is now the host`);
  } else {
    rooms.delete(room.code);
  }
}

// ---------- http + ws ----------

const indexHtml = () => fs.readFileSync(path.join(DIR, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(indexHtml());
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ server, maxPayload: LIMITS.maxPayload });

wss.on('connection', ws => {
  ws.room = null;
  ws.alive = true;
  ws.msgCount = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    if (++ws.msgCount > LIMITS.messagesPerSecond) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'ping') return send(ws, { t: 'pong' });
    let err;
    try {
      if (m.t === 'create') err = handleCreate(ws, m);
      else if (m.t === 'join') err = handleJoin(ws, m);
      else err = handleInRoom(ws, m);
    } catch (e) {
      console.error(e);
      err = 'Server error, try again.';
    }
    if (err) send(ws, { t: 'error', msg: err });
  });
  ws.on('close', () => {
    const room = ws.room;
    if (room && rooms.has(room.code)) {
      const s = seatOf(room, ws);
      if (s >= 0) { room.game.seats[s].ws = null; broadcast(room); }
    }
  });
});

setInterval(() => wss.clients.forEach(ws => { ws.msgCount = 0; }), 1000);

// Drop dead connections, delete idle rooms, and push clock updates.
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.alive) return ws.terminate();
    ws.alive = false;
    ws.ping();
  });
  const now = Date.now();
  for (const [code, room] of rooms) {
    const anyone = room.game.seats.some(p => p && p.ws && p.ws.readyState === 1);
    if (anyone) room.lastActive = now;
    else if (now - room.lastActive > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 30000);

server.listen(PORT, () => console.log(`Chip Stack listening on ${PORT}`));
