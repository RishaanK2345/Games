// Plays a whole match against the server with two fake players. Run: npm test
import { WebSocket } from 'ws';

process.env.PORT = process.env.PORT || '18080';
const { server, RULES } = await import('./server.js');
const URL = 'ws://localhost:' + process.env.PORT;
let fails = 0;
const ok = (cond, what) => { console.log((cond ? 'ok   ' : 'FAIL ') + what); if (!cond) fails++; };

function player(name) {
  const ws = new WebSocket(URL), inbox = [];
  const waiters = [];
  ws.on('message', d => { const m = JSON.parse(d); inbox.push(m); for (const w of [...waiters]) if (w.test(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); } });
  return {
    ws, inbox, name,
    send: m => ws.send(JSON.stringify(m)),
    wait: (t, test = () => true, ms = 6000) => new Promise((res, rej) => {
      const found = inbox.find(m => m.t === t && test(m));
      if (found) { inbox.splice(inbox.indexOf(found), 1); return res(found); }
      const w = { test: m => m.t === t && test(m), res: m => { inbox.splice(inbox.indexOf(m), 1); res(m); } };
      waiters.push(w); setTimeout(() => rej(new Error('timed out waiting for ' + t)), ms);
    }),
    open: () => new Promise(r => ws.on('open', r)),
  };
}

const a = player('Alice'), b = player('Bob');
await Promise.all([a.open(), b.open()]);
a.send({ t: 'create', name: 'Alice<script>' });
const roomA = await a.wait('room');
ok(/^[A-Z]{4}$/.test(roomA.code), 'room code looks like ABCD: ' + roomA.code);
ok(roomA.names[0] === 'Alicescript', 'names are cleaned: ' + roomA.names[0]);

b.send({ t: 'join', code: 'ZZZZ', name: 'Bob' });
ok((await b.wait('error')).msg === 'No room with that code', 'wrong code is refused');
b.send({ t: 'join', code: roomA.code.toLowerCase(), name: 'Bob' });
const roomB = await b.wait('room', m => m.names[1] === 'Bob');
ok(roomB.you === 1, 'second player joins as player 2 (lowercase code works)');

const c = player('Carl'); await c.open();
c.send({ t: 'join', code: roomA.code, name: 'Carl' });
ok((await c.wait('error')).msg === 'That room is full', 'a third player is refused');
c.ws.close();

// relay before the match is ignored, hits before the fight do nothing
a.send({ t: 'hit', dmg: 8 });
a.send({ t: 'ready', on: true }); b.send({ t: 'ready', on: true });
const r1a = await a.wait('round'), r1b = await b.wait('round');
ok(r1a.seed === r1b.seed && r1a.round === 1, 'both get round 1 with the same arena seed');
ok(r1a.side !== r1b.side, 'they start on opposite sides');
a.send({ t: 'hit', dmg: 8 });                               // during the countdown: ignored
await a.wait('fight', () => true, 5000);
ok(!a.inbox.some(m => m.t === 'hp'), 'hits during the countdown are ignored');

// movement is relayed to the other player only
a.send({ t: 's', x: 10, y: 20, a: 1, w: 'ar' });
const rel = await b.wait('s');
ok(rel.x === 10 && rel.from === 0, 'movement reaches the other player');

// a big hit is capped at maxHit, and heal works once
a.send({ t: 'hit', dmg: 3 });
let hp = await b.wait('hp');
ok(hp.hp[1] === RULES.hp - 3 && hp.target === 1, 'a 3 damage hit takes 3 off player 2');
b.send({ t: 'heal' });
hp = await a.wait('hp', m => m.dmg < 0);
ok(hp.hp[1] === RULES.hp - 1, 'medkit heals 2');
b.send({ t: 'heal' });
await new Promise(r => setTimeout(r, 200));
ok(!a.inbox.some(m => m.t === 'hp' && m.dmg < 0), 'a second medkit in the same round is refused');

// flood of hits: budget stops it
for (let k = 0; k < 30; k++) a.send({ t: 'hit', dmg: 999 });
const end1 = await a.wait('roundEnd');
ok(end1.winner === 0 && end1.scores[0] === 1, 'player 1 wins round 1 (999 damage capped, still a kill)');
await new Promise(r => setTimeout(r, 300));
const hpMsgs = a.inbox.filter(m => m.t === 'hp');
ok(hpMsgs.every(m => m.dmg <= RULES.maxHit), 'no single hit did more than ' + RULES.maxHit);

// own grenade
const r2 = await a.wait('round', () => true, 8000);
ok(r2.round === 2 && r2.side !== r1a.side, 'round 2 starts and the sides swap');
await a.wait('fight');
a.send({ t: 'hit', dmg: 8, self: true });
const end2 = await b.wait('roundEnd', m => m.scores[0] + m.scores[1] === 2);
ok(end2.winner === 1, 'blowing yourself up gives the round to the other player');

// play out the match: player 1 wins the next rounds
a.inbox.length = 0;
for (let rnd = 3; ; rnd++) {
  await a.wait('round', () => true, 8000); await a.wait('fight');
  a.send({ t: 'hit', dmg: 8 });
  const e = await a.wait('roundEnd');
  if (e.matchOver) { ok(e.scores[0] === 3, 'match ends at 3 round wins: ' + e.scores.join('-')); break; }
}
const me = await b.wait('matchEnd', () => true, 8000);
  b.inbox.length = 0;
ok(me.winner === 0, 'both told who won the match');

// rematch needs both ready again
a.send({ t: 'ready', on: true }); b.send({ t: 'ready', on: true });
const rm = await a.wait('round', m => m.round === 1, 5000);
ok(rm.scores[0] === 0, 'rematch starts from 0-0');

// one leaves mid match: the other goes back to the lobby and keeps the code
b.ws.close();
await a.wait('left');
const lobby = await a.wait('room', m => m.phase === 'lobby');
ok(lobby.names[1] === null && lobby.code === roomA.code, 'the one left keeps the room code in the lobby');
const d = player('Dee'); await d.open();
d.send({ t: 'join', code: roomA.code, name: 'Dee' });
ok((await d.wait('room')).you === 1, 'someone new can join the same code');

a.ws.close(); d.ws.close();
setTimeout(() => { server.close(); console.log(fails ? fails + ' FAILED' : 'all passed'); process.exit(fails ? 1 : 0); }, 300);
