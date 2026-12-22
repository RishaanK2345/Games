// Poker chip engine: no cards, just chips. Players deal real cards; this tracks
// stacks, blinds, the button, whose turn it is, bets, pots and side pots.
// Pure game logic, no networking, so it can be tested on its own.

export const MAX_SEATS = 10;

// Default game: 750 chips, both blinds 10 every hand. DEFAULT_LEVELS is the schedule for tournament presets.
export const DEFAULT_LEVELS = [
  [10, 20], [15, 30], [25, 50], [50, 100], [75, 150], [100, 200], [150, 300], [200, 400],
  [300, 600], [400, 800], [500, 1000], [600, 1200], [800, 1600], [1000, 2000], [1500, 3000], [2000, 4000],
];
// Standard casino colors.
export const DEFAULT_CHIPS = [
  { value: 5, color: '#f2f2f2' },
  { value: 25, color: '#e0263b' },
  { value: 100, color: '#1b1b1f' },
  { value: 500, color: '#8b3fd9' },
  { value: 1000, color: '#f2c230' },
];
const OLD_MULTS = [1, 2, 3, 5, 8, 10, 15, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1000];

export function blindsFor(game, level = game.level) {
  const L = game.settings.levels;
  const [sb, bb] = L[Math.max(0, Math.min(level, L.length - 1))];
  return { sb, bb };
}

export const lastLevel = game => game.settings.levels.length - 1;

function cleanLevels(levels, sb) {
  if (Array.isArray(levels)) {
    const out = levels
      .map(l => [clampInt(l && l[0], 1, 1e8, 0), clampInt(l && l[1], 1, 1e8, 0)])
      .filter(([a, b]) => a > 0 && b >= a)
      .slice(0, 40);
    if (out.length) return out;
  }
  if (sb !== undefined) { // older settings: one small blind, schedule from multiples
    const s = clampInt(sb, 1, 1e6, 10);
    return OLD_MULTS.map(m => [s * m, s * 2 * m]);
  }
  return [[10, 10]]; // default: flat 10 from both blinds every hand, never goes up
}

function cleanChips(chips) {
  if (!Array.isArray(chips)) return DEFAULT_CHIPS.map(c => ({ ...c }));
  const seen = new Set();
  const out = chips
    .map(c => ({ value: clampInt(c && c.value, 1, 1e8, 0), color: /^#[0-9a-f]{6}$/i.test(c && c.color) ? c.color : '#888888' }))
    .filter(c => c.value > 0 && !seen.has(c.value) && seen.add(c.value))
    .sort((a, b) => a.value - b.value)
    .slice(0, 8);
  return out.length ? out : DEFAULT_CHIPS.map(c => ({ ...c }));
}

// Smallest chip: bets and split pots are paid in multiples of it where possible.
export const chipUnit = game => game.settings.chips[0].value;

export function newGame(settings = {}) {
  const s = {
    startStack: clampInt(settings.startStack, 10, 1e8, 750),
    levels: cleanLevels(settings.levels, settings.sb),
    levelMinutes: clampInt(settings.levelMinutes, 0, 240, 0), // 0 = blinds never go up
    chips: cleanChips(settings.chips),
  };
  return {
    settings: s,
    seats: Array(MAX_SEATS).fill(null),
    level: 0,
    clock: { running: false, levelStartedAt: 0, pausedElapsed: 0 }, // ms
    dealer: -1,
    hand: null,
    handNumber: 0,
    history: [],   // undo snapshots for the current hand
    loans: [],     // { lender, borrower, amount } by player name
    log: [],
  };
}

function clampInt(v, lo, hi, dflt) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

export function newPlayer(name, stack) {
  return {
    name, stack,
    sittingOut: false,
    inHand: false, folded: false, allIn: false,
    bet: 0,        // chips put in on this street
    committed: 0,  // chips put in this whole hand (includes bet)
    acted: false,  // has acted since the last full raise
  };
}

export function addLog(game, text) {
  game.log.push({ t: Date.now(), text });
  if (game.log.length > 60) game.log.shift();
}

// ---------- blind clock ----------

export function levelElapsed(game, now = Date.now()) {
  const c = game.clock;
  return c.running ? c.pausedElapsed + (now - c.levelStartedAt) : c.pausedElapsed;
}

export function levelMsLeft(game, now = Date.now()) {
  if (!game.settings.levelMinutes) return null;
  return Math.max(0, game.settings.levelMinutes * 60000 - levelElapsed(game, now));
}

export function startClock(game, now = Date.now()) {
  if (game.clock.running) return;
  game.clock.running = true;
  game.clock.levelStartedAt = now;
}

export function pauseClock(game, now = Date.now()) {
  if (!game.clock.running) return;
  game.clock.pausedElapsed += now - game.clock.levelStartedAt;
  game.clock.running = false;
}

export function setLevel(game, level, now = Date.now()) {
  game.level = Math.max(0, Math.min(lastLevel(game), level));
  game.clock.pausedElapsed = 0;
  game.clock.levelStartedAt = now;
  const b = blindsFor(game);
  addLog(game, `Blinds now ${b.sb}/${b.bb}`);
}

// Blinds go up between hands only, never in the middle of one.
function checkLevelUp(game, now) {
  if (!game.settings.levelMinutes) return;
  while (levelMsLeft(game, now) === 0 && game.level < lastLevel(game)) {
    setLevel(game, game.level + 1, now);
  }
}

// ---------- seat helpers ----------

const inHandP = p => p && p.inHand;
const live = p => inHandP(p) && !p.folded;               // still in the pot
const canAct = p => live(p) && !p.allIn;                 // can still put chips in

function nextSeat(game, from, pred) {
  for (let i = 1; i <= MAX_SEATS; i++) {
    const s = (from + i + MAX_SEATS) % MAX_SEATS;
    if (pred(game.seats[s], s)) return s;
  }
  return -1;
}

const count = (game, pred) => game.seats.filter(p => pred(p)).length;

export const eligibleForHand = p => p && !p.sittingOut && p.stack > 0;

// ---------- hand flow ----------

export function canStartHand(game) {
  return (!game.hand || game.hand.status === 'done') && count(game, eligibleForHand) >= 2;
}

export function startHand(game, now = Date.now()) {
  cleanupLeavers(game);
  if (!canStartHand(game)) return 'Need at least 2 players with chips who are not sitting out.';
  checkLevelUp(game, now);
  startClock(game, now);
  const { sb: sbAmt, bb: bbAmt } = blindsFor(game);

  game.seats.forEach(p => {
    if (!p) return;
    Object.assign(p, { inHand: eligibleForHand(p), folded: false, allIn: false, bet: 0, committed: 0, acted: false });
  });

  const players = count(game, eligibleForHand);
  const dealer = nextSeat(game, game.dealer < 0 ? Math.floor(Math.random() * MAX_SEATS) : game.dealer, inHandP);
  game.dealer = dealer;
  // Heads up: the button posts the small blind and acts first before the flop.
  const sb = players === 2 ? dealer : nextSeat(game, dealer, inHandP);
  const bb = nextSeat(game, sb, inHandP);

  game.handNumber++;
  game.history = [];
  game.hand = {
    number: game.handNumber,
    dealer, sb, bb,
    sbAmt, bbAmt,
    street: 'preflop',
    status: 'betting',     // betting -> showdown (host picks winners) -> done
    currentBet: 0,
    minRaise: bbAmt,
    toAct: -1,
    pots: null,            // filled at showdown
    winners: null,         // summary when done
  };
  addLog(game, `Hand #${game.handNumber}: ${game.seats[dealer].name} has the button`);
  post(game, sb, sbAmt, 'small blind');
  post(game, bb, bbAmt, 'big blind');
  game.hand.currentBet = Math.max(bbAmt, game.seats[sb].bet, game.seats[bb].bet);
  game.hand.toAct = bb;
  moveOn(game);
  return null;
}

function post(game, seat, amt, label) {
  const p = game.seats[seat];
  const a = Math.min(amt, p.stack);
  put(p, a);
  addLog(game, `${p.name} posts ${label} ${a}${p.allIn ? ' (all in)' : ''}`);
}

function put(p, a) {
  p.stack -= a;
  p.bet += a;
  p.committed += a;
  if (p.stack === 0) p.allIn = true;
}

export function potTotal(game) {
  return game.seats.reduce((s, p) => s + (p && p.inHand ? p.committed : 0), 0);
}

// What the player at `seat` is allowed to do right now.
export function legalActions(game, seat) {
  const h = game.hand;
  const p = game.seats[seat];
  if (!h || h.status !== 'betting' || h.toAct !== seat || !canAct(p)) return null;
  const toCall = Math.max(0, h.currentBet - p.bet);
  const maxTo = p.bet + p.stack;
  const othersCanAct = game.seats.some((q, i) => i !== seat && canAct(q));
  const canRaise = !p.acted && othersCanAct && maxTo > h.currentBet;
  const minTo = Math.min(maxTo, h.currentBet + h.minRaise);
  return {
    canCheck: toCall === 0,
    toCall: Math.min(toCall, p.stack),
    canRaise,
    minTo,        // smallest legal bet/raise (as a "raise to" total)
    maxTo,        // all in
    isBet: h.currentBet === 0,
  };
}

function snapshot(game) {
  game.history.push(JSON.stringify({
    hand: game.hand,
    seats: game.seats.map(p => p && { stack: p.stack, inHand: p.inHand, folded: p.folded, allIn: p.allIn, bet: p.bet, committed: p.committed, acted: p.acted }),
    logLen: game.log.length,
  }));
  if (game.history.length > 200) game.history.shift();
}

export function undo(game) {
  const snap = game.history.pop();
  if (!snap) return 'Nothing to undo this hand.';
  const s = JSON.parse(snap);
  game.hand = s.hand;
  s.seats.forEach((g, i) => {
    const p = game.seats[i];
    if (p && g) Object.assign(p, g);
    else if (p && !g) Object.assign(p, { inHand: false, folded: false, allIn: false, bet: 0, committed: 0, acted: false });
  });
  game.log.length = Math.min(game.log.length, s.logLen);
  addLog(game, 'Last action undone');
  return null;
}

// type: fold | check | call | raise | allin. amount = "raise to" total for raise.
export function act(game, seat, type, amount) {
  const legal = legalActions(game, seat);
  if (!legal) return "It's not your turn.";
  const h = game.hand;
  const p = game.seats[seat];

  if (type === 'allin') {
    if (legal.canRaise) { type = 'raise'; amount = legal.maxTo; }
    else type = 'call';
  }
  if (type === 'check' && !legal.canCheck) return 'You cannot check, there is a bet to call.';
  if (type === 'call' && legal.canCheck) type = 'check';

  snapshot(game);
  if (type === 'fold') {
    p.folded = true;
    addLog(game, `${p.name} folds`);
  } else if (type === 'check') {
    p.acted = true;
    addLog(game, `${p.name} checks`);
  } else if (type === 'call') {
    put(p, legal.toCall);
    p.acted = true;
    addLog(game, `${p.name} calls ${legal.toCall}${p.allIn ? ' (all in)' : ''}`);
  } else if (type === 'raise') {
    if (!legal.canRaise) { game.history.pop(); return 'Raising is not allowed here, you can only call or fold.'; }
    let to = Math.floor(Number(amount));
    if (!Number.isFinite(to)) { game.history.pop(); return 'Bad amount.'; }
    to = Math.min(to, legal.maxTo);
    if (to < legal.minTo) { game.history.pop(); return `Minimum ${legal.isBet ? 'bet' : 'raise to'} is ${legal.minTo}.`; }
    const raiseBy = to - h.currentBet;
    put(p, to - p.bet);
    if (raiseBy >= h.minRaise) {
      // Full raise: reopens betting for everyone.
      h.minRaise = raiseBy;
      game.seats.forEach(q => { if (q && q !== p) q.acted = false; });
    }
    // A short all-in raise does not reopen raising: people who already acted
    // just have to call the extra or fold.
    h.currentBet = Math.max(h.currentBet, to);
    p.acted = true;
    const word = legal.isBet ? 'bets' : 'raises to';
    addLog(game, `${p.name} ${word} ${to}${p.allIn ? ' (all in)' : ''}`);
  } else {
    game.history.pop();
    return 'Unknown action.';
  }
  moveOn(game);
  return null;
}

const needsAction = (game, p) => canAct(p) && (!p.acted || p.bet < game.hand.currentBet);

function roundDone(game) {
  const h = game.hand;
  const actors = game.seats.filter(p => canAct(p));
  if (actors.length === 0) return true;
  if (actors.length === 1) {
    // Nobody left to bet against: done once they've matched the bet.
    const p = actors[0];
    const othersLive = count(game, live) > 1;
    return p.bet >= h.currentBet && othersLive;
  }
  return !actors.some(p => needsAction(game, p));
}

// Find the next player to act, or finish the street / hand.
function moveOn(game) {
  const h = game.hand;
  if (count(game, live) === 1) return finishUncontested(game);
  if (roundDone(game)) return nextStreet(game);
  const cur = h.toAct;
  // On the first call (from startHand) toAct is the big blind, so the search starts after them.
  h.toAct = nextSeat(game, cur, p => needsAction(game, p));
}

const STREETS = ['preflop', 'flop', 'turn', 'river', 'showdown'];
const DEAL_TEXT = { flop: 'Deal the flop (3 cards)', turn: 'Deal the turn', river: 'Deal the river' };

function nextStreet(game) {
  const h = game.hand;
  for (;;) {
    game.seats.forEach(p => { if (p) { p.bet = 0; p.acted = false; } });
    h.currentBet = 0;
    h.minRaise = h.bbAmt;
    h.street = STREETS[STREETS.indexOf(h.street) + 1];
    if (h.street === 'showdown') return showdown(game);
    addLog(game, `-- ${DEAL_TEXT[h.street]} --`);
    if (count(game, canAct) >= 2) break;
    // Everyone (or all but one) is all in: just run out the board.
  }
  h.toAct = nextSeat(game, h.dealer, canAct);
}

// Split everything that was put in into a main pot and side pots.
export function buildPots(game) {
  const contrib = game.seats.map(p => (p && p.inHand ? p.committed : 0));
  const liveSeats = game.seats.map((p, i) => (live(p) ? i : -1)).filter(i => i >= 0);
  const levels = [...new Set(liveSeats.map(i => contrib[i]))].filter(v => v > 0).sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const lvl of levels) {
    let amount = 0;
    contrib.forEach(c => { amount += Math.max(0, Math.min(c, lvl) - prev); });
    const eligible = liveSeats.filter(i => contrib[i] >= lvl);
    if (amount > 0) {
      // Pots with the same players in them get merged.
      const last = pots[pots.length - 1];
      if (last && last.eligible.join() === eligible.join()) last.amount += amount;
      else pots.push({ amount, eligible, winners: null });
    }
    prev = lvl;
  }
  // Chips from folded players above the top live level go into the last pot.
  const extra = contrib.reduce((s, c) => s + Math.max(0, c - prev), 0);
  if (extra > 0 && pots.length) pots[pots.length - 1].amount += extra;
  return pots;
}

function finishUncontested(game) {
  const h = game.hand;
  const winner = game.seats.findIndex(live);
  const total = potTotal(game);
  game.seats[winner].stack += total;
  h.pots = [{ amount: total, eligible: [winner], winners: [winner] }];
  addLog(game, `${game.seats[winner].name} wins ${total} (everyone else folded)`);
  endHand(game);
}

function showdown(game) {
  const h = game.hand;
  h.toAct = -1;
  h.pots = buildPots(game);
  h.status = 'showdown';
  addLog(game, '-- Showdown: flip your cards --');
  // A pot with only one player in it (an uncalled bet) goes straight back.
  h.pots.forEach((pot, i) => { if (pot.eligible.length === 1) payPot(game, i, pot.eligible); });
  if (h.pots.every(p => p.winners)) endHand(game);
}

function payPot(game, potIndex, winners) {
  const h = game.hand;
  const pot = h.pots[potIndex];
  // Odd chips go to the first winner left of the button.
  const ordered = [];
  for (let i = 1; i <= MAX_SEATS; i++) {
    const s = (h.dealer + i) % MAX_SEATS;
    if (winners.includes(s)) ordered.push(s);
  }
  // Split in whole chips of the smallest size; leftover chips go one each from the left of the button.
  const unit = pot.amount % chipUnit(game) === 0 ? chipUnit(game) : 1;
  const units = pot.amount / unit;
  const share = Math.floor(units / ordered.length);
  let odd = units - share * ordered.length;
  ordered.forEach(s => {
    game.seats[s].stack += (share + (odd > 0 ? 1 : 0)) * unit;
    if (odd > 0) odd--;
  });
  pot.winners = ordered;
  const label = h.pots.length > 1 ? (potIndex === 0 ? 'main pot' : `side pot ${potIndex}`) : 'the pot';
  const names = ordered.map(s => game.seats[s].name).join(' & ');
  addLog(game, `${names} ${ordered.length > 1 ? 'split' : 'wins'} ${label} (${pot.amount})`);
}

// Host picks who won a pot at showdown (one or more seats for a split).
export function award(game, potIndex, winners) {
  const h = game.hand;
  if (!h || h.status !== 'showdown') return 'No showdown right now.';
  const pot = h.pots[potIndex];
  if (!pot) return 'No such pot.';
  if (pot.winners) return 'That pot was already paid.';
  const w = [...new Set((winners || []).map(Number))].filter(s => pot.eligible.includes(s));
  if (!w.length) return 'Pick at least one player who is in that pot.';
  snapshot(game);
  payPot(game, potIndex, w);
  if (h.pots.every(p => p.winners)) endHand(game);
  return null;
}

function endHand(game) {
  const h = game.hand;
  h.status = 'done';
  h.toAct = -1;
  game.seats.forEach(p => {
    if (!p) return;
    p.bet = 0;
    p.acted = false;
    if (p.inHand && p.stack === 0) addLog(game, `${p.name} is out of chips`);
  });
}

// ---------- seats ----------

export function seatPlayer(game, player) {
  const s = game.seats.findIndex(x => !x);
  if (s < 0) return -1;
  game.seats[s] = player;
  return s;
}

// Remove a player. If it's mid hand, their chips already in the pot stay there (counts as a fold).
export function removePlayer(game, seat) {
  const p = game.seats[seat];
  if (!p) return;
  const h = game.hand;
  if (h && h.status === 'betting' && live(p)) {
    if (h.toAct === seat) { act(game, seat, 'fold'); }
    else { snapshot(game); p.folded = true; addLog(game, `${p.name} folds`); if (count(game, live) === 1) finishUncontested(game); }
  }
  if (h && h.status !== 'done' && p.inHand && p.committed > 0) {
    // Leave a ghost seat so the chips still count toward the pot, unseat after the hand.
    p.leaving = true;
    return;
  }
  game.seats[seat] = null;
}

export function cleanupLeavers(game) {
  game.seats.forEach((p, i) => { if (p && p.leaving) game.seats[i] = null; });
}

export function setStack(game, seat, stack) {
  const p = game.seats[seat];
  if (!p) return 'Empty seat.';
  if (game.hand && game.hand.status !== 'done' && p.inHand) return 'Change stacks between hands.';
  p.stack = clampInt(stack, 0, 1e9, p.stack);
  addLog(game, `${p.name}'s stack set to ${p.stack}`);
  return null;
}

// What a screen needs to draw the table. Shared by the server and one-device mode.
export function view(game, { code = '', you = -1, host = -1, connected = () => true } = {}) {
  const g = game;
  const h = g.hand;
  return {
    code, you, host,
    settings: g.settings,
    level: g.level,
    blinds: blindsFor(g),
    nextBlinds: blindsFor(g, g.level + 1),
    levelMsLeft: levelMsLeft(g),
    clockRunning: g.clock.running,
    handNumber: g.handNumber,
    dealer: g.dealer,
    canStart: canStartHand(g),
    hand: h && {
      number: h.number, dealer: h.dealer, sb: h.sb, bb: h.bb, sbAmt: h.sbAmt, bbAmt: h.bbAmt,
      street: h.street, status: h.status, currentBet: h.currentBet, minRaise: h.minRaise, toAct: h.toAct,
      pots: h.pots,
    },
    pot: h && h.status !== 'done' ? potTotal(g) : 0,
    turnLegal: h && h.toAct >= 0 ? legalActions(g, h.toAct) : null,
    canUndo: g.history.length > 0,
    loans: g.loans || [],
    seats: g.seats.map(p => p && {
      name: p.name, stack: p.stack, bet: p.bet, committed: p.committed,
      inHand: p.inHand, folded: p.folded, allIn: p.allIn, sittingOut: p.sittingOut,
      connected: connected(p), local: !!p.local, leaving: !!p.leaving,
    }),
    log: g.log.slice(-40),
  };
}

// ---------- loans between players ----------

function busyInHand(game, seat) {
  const h = game.hand;
  const p = game.seats[seat];
  return h && h.status !== 'done' && p.inHand && !p.leaving;
}

export function debtsOf(game, name) {
  return (game.loans || []).filter(l => l.borrower === name);
}

// Lender gives chips to borrower; the debt is recorded until it's paid back.
export function loan(game, lenderSeat, borrowerSeat, amount) {
  const lender = game.seats[lenderSeat], borrower = game.seats[borrowerSeat];
  if (!lender || !borrower || lenderSeat === borrowerSeat) return 'Pick two different players.';
  const a = Math.floor(Number(amount));
  if (!Number.isFinite(a) || a <= 0) return 'Enter an amount.';
  if (busyInHand(game, lenderSeat) || busyInHand(game, borrowerSeat)) return 'Loans happen between hands (or when neither player is in the hand).';
  if (a > lender.stack) return `${lender.name} only has ${lender.stack}.`;
  lender.stack -= a;
  borrower.stack += a;
  game.loans = game.loans || [];
  const l = game.loans.find(x => x.lender === lender.name && x.borrower === borrower.name);
  if (l) l.amount += a; else game.loans.push({ lender: lender.name, borrower: borrower.name, amount: a });
  game.history = []; // stacks changed outside the hand, so undo can't go back past this
  addLog(game, `${lender.name} lent ${borrower.name} ${a}`);
  return null;
}

export function repay(game, borrowerSeat, lenderName, amount) {
  const borrower = game.seats[borrowerSeat];
  const lenderSeat = game.seats.findIndex(p => p && p.name === lenderName);
  const lender = game.seats[lenderSeat];
  const l = (game.loans || []).find(x => x.lender === lenderName && borrower && x.borrower === borrower.name);
  if (!l) return 'No loan to pay back.';
  if (!lender) return `${lenderName} isn't at the table anymore.`;
  const a = Math.min(Math.floor(Number(amount)) || l.amount, l.amount);
  if (a <= 0) return 'Enter an amount.';
  if (busyInHand(game, borrowerSeat) || busyInHand(game, lenderSeat)) return 'Pay back between hands.';
  if (a > borrower.stack) return `You only have ${borrower.stack}.`;
  borrower.stack -= a;
  lender.stack += a;
  l.amount -= a;
  if (l.amount === 0) game.loans = game.loans.filter(x => x !== l);
  game.history = [];
  addLog(game, `${borrower.name} paid ${lender.name} back ${a}${l.amount ? ` (still owes ${l.amount})` : ' (all paid)'}`);
  return null;
}
