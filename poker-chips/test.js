// Engine tests: node test.js
import assert from 'node:assert/strict';
import * as E from './engine.js';

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok  ', name); }
  catch (e) { console.log('FAIL', name); console.log(e); process.exitCode = 1; }
}

function table(stacks, opts = {}) {
  const g = E.newGame({ sb: 5, startStack: 1000, levelMinutes: 0, ...opts });
  stacks.forEach((s, i) => { g.seats[i] = E.newPlayer('P' + i, s); });
  g.dealer = (opts.dealerBefore ?? -1);
  return g;
}
const ok = r => assert.equal(r, null, r);
const total = g => g.seats.reduce((s, p) => s + (p ? p.stack : 0), 0) + (g.hand && g.hand.status !== 'done' ? E.potTotal(g) : 0);

test('3 players: blinds, order, everyone folds to BB', () => {
  const g = table([1000, 1000, 1000], { dealerBefore: 2 });
  ok(E.startHand(g));
  const h = g.hand;
  assert.equal(h.dealer, 0); assert.equal(h.sb, 1); assert.equal(h.bb, 2);
  assert.equal(g.seats[1].stack, 995); assert.equal(g.seats[2].stack, 990);
  assert.equal(h.toAct, 0); // UTG = button with 3 handed
  ok(E.act(g, 0, 'fold'));
  ok(E.act(g, 1, 'fold'));
  assert.equal(h.status, 'done');
  assert.equal(g.seats[2].stack, 1005);
  assert.equal(total(g), 3000);
});

test('heads up: button is SB and acts first preflop, BB first after', () => {
  const g = table([1000, 1000], { dealerBefore: 1 });
  ok(E.startHand(g));
  const h = g.hand;
  assert.equal(h.dealer, 0); assert.equal(h.sb, 0); assert.equal(h.bb, 1);
  assert.equal(h.toAct, 0);
  ok(E.act(g, 0, 'call'));
  assert.equal(h.toAct, 1, 'BB gets option');
  ok(E.act(g, 1, 'check'));
  assert.equal(h.street, 'flop');
  assert.equal(h.toAct, 1, 'BB acts first postflop heads up');
});

test('BB option to raise after limps', () => {
  const g = table([1000, 1000, 1000], { dealerBefore: 2 });
  ok(E.startHand(g));
  ok(E.act(g, 0, 'call')); ok(E.act(g, 1, 'call'));
  const l = E.legalActions(g, 2);
  assert.ok(l.canCheck && l.canRaise);
  ok(E.act(g, 2, 'raise', 40));
  assert.equal(g.hand.street, 'preflop');
  assert.equal(g.hand.toAct, 0);
  assert.equal(E.act(g, 0, 'raise', 50), 'Minimum raise to is 70.');
  ok(E.act(g, 0, 'raise', 70));
  ok(E.act(g, 1, 'fold')); ok(E.act(g, 2, 'call'));
  assert.equal(g.hand.street, 'flop');
  assert.equal(E.potTotal(g), 150);
  assert.equal(g.hand.toAct, 2, 'first live player left of button');
});

test('full street sequence to showdown and award', () => {
  const g = table([1000, 1000, 1000], { dealerBefore: 2 });
  ok(E.startHand(g));
  ok(E.act(g, 0, 'call')); ok(E.act(g, 1, 'call')); ok(E.act(g, 2, 'check'));
  for (const st of ['flop', 'turn', 'river']) {
    assert.equal(g.hand.street, st);
    ok(E.act(g, 1, 'check')); ok(E.act(g, 2, 'check')); ok(E.act(g, 0, 'check'));
  }
  assert.equal(g.hand.status, 'showdown');
  assert.equal(g.hand.pots.length, 1);
  ok(E.award(g, 0, [1, 2])); // split 30 between seats 1 and 2
  assert.equal(g.hand.status, 'done');
  assert.equal(g.seats[1].stack, 1005); assert.equal(g.seats[2].stack, 1005); assert.equal(g.seats[0].stack, 990);
});

test('side pots with three all-ins of different sizes', () => {
  const g = table([100, 300, 1000, 1000], { dealerBefore: 3 });
  ok(E.startHand(g)); // button 0, sb 1, bb 2, utg 3
  ok(E.act(g, 3, 'allin'));   // 1000
  ok(E.act(g, 0, 'allin'));   // 100
  ok(E.act(g, 1, 'allin'));   // 300
  ok(E.act(g, 2, 'call'));    // 1000
  assert.equal(g.hand.status, 'showdown');
  const pots = g.hand.pots;
  assert.deepEqual(pots.map(p => p.amount), [400, 600, 1400]);
  assert.deepEqual(pots.map(p => p.eligible), [[0, 1, 2, 3], [1, 2, 3], [2, 3]]);
  ok(E.award(g, 0, [0])); ok(E.award(g, 1, [1])); ok(E.award(g, 2, [3]));
  assert.deepEqual(g.seats.filter(Boolean).map(p => p.stack), [400, 600, 0, 1400]);
  assert.equal(total(g), 2400);
});

test('uncalled bet comes back automatically', () => {
  const g = table([1000, 200], { dealerBefore: 1 });
  ok(E.startHand(g));
  ok(E.act(g, 0, 'raise', 600));
  ok(E.act(g, 1, 'allin'));     // call for 200 total
  assert.equal(g.hand.status, 'showdown');
  assert.deepEqual(g.hand.pots.map(p => p.amount), [400, 400]);
  assert.ok(g.hand.pots[1].winners, 'uncalled 400 auto returned');
  assert.equal(g.seats[0].stack, 400 + 400);
  ok(E.award(g, 0, [1]));
  assert.deepEqual(g.seats.filter(Boolean).map(p => p.stack), [800, 400]);
});

test('short all-in does not reopen raising', () => {
  const g = table([1000, 1000, 130], { dealerBefore: 2 });
  ok(E.startHand(g)); // btn 0, sb 1, bb 2 (130)
  ok(E.act(g, 0, 'raise', 100));
  ok(E.act(g, 1, 'call'));
  ok(E.act(g, 2, 'allin')); // to 130: raise of 30 < 90, not a full raise
  assert.equal(g.hand.toAct, 0);
  const l = E.legalActions(g, 0);
  assert.equal(l.canRaise, false);
  assert.equal(l.toCall, 30);
  ok(E.act(g, 0, 'call')); ok(E.act(g, 1, 'call'));
  assert.equal(g.hand.street, 'flop');
});

test('undo restores the previous action', () => {
  const g = table([1000, 1000, 1000], { dealerBefore: 2 });
  ok(E.startHand(g));
  ok(E.act(g, 0, 'raise', 50));
  ok(E.undo(g));
  assert.equal(g.hand.toAct, 0);
  assert.equal(g.seats[0].stack, 1000);
  assert.equal(g.hand.currentBet, 10);
});

test('button moves and skips busted / sitting out players', () => {
  const g = table([1000, 0, 1000, 1000], { dealerBefore: 3 });
  g.seats[2].sittingOut = true;
  ok(E.startHand(g));
  assert.equal(g.hand.dealer, 0);
  assert.equal(g.seats[1].inHand, false);
  assert.equal(g.seats[2].inHand, false);
  ok(E.act(g, 0, 'fold'));
  ok(E.startHand(g));
  assert.equal(g.hand.dealer, 3);
});

test('blinds go up between hands only', () => {
  const g = table([1000, 1000], { dealerBefore: 1, levelMinutes: 1 });
  ok(E.startHand(g, 0));
  assert.equal(g.hand.bbAmt, 10);
  ok(E.act(g, 0, 'fold'));
  ok(E.startHand(g, 61000));
  assert.equal(g.hand.bbAmt, 20);
});

test('everyone all in preflop runs out to showdown', () => {
  const g = table([500, 500, 500], { dealerBefore: 2 });
  ok(E.startHand(g));
  ok(E.act(g, 0, 'allin')); ok(E.act(g, 1, 'allin')); ok(E.act(g, 2, 'allin'));
  assert.equal(g.hand.status, 'showdown');
  assert.equal(g.hand.pots[0].amount, 1500);
});

test('player leaving mid hand folds and their chips stay in pot', () => {
  const g = table([1000, 1000, 1000], { dealerBefore: 2 });
  ok(E.startHand(g));
  E.removePlayer(g, 2); // BB leaves while seat 0 to act
  ok(E.act(g, 0, 'call'));
  ok(E.act(g, 1, 'fold'));
  assert.equal(g.hand.status, 'done');
  assert.equal(g.seats[0].stack, 1015);
  ok(E.startHand(g));
  assert.equal(g.seats[2], null);
});

test('default 5/10 blinds play correctly', () => {
  const g = E.newGame();
  ['A', 'B', 'C'].forEach((n, i) => { g.seats[i] = E.newPlayer(n, 750); });
  g.dealer = 2;
  ok(E.startHand(g)); // btn A, sb B, bb C
  assert.equal(g.seats[1].stack, 745); assert.equal(g.seats[2].stack, 740);
  ok(E.act(g, 0, 'call'));
  assert.equal(E.legalActions(g, 1).toCall, 5, 'small blind completes for 5');
  ok(E.act(g, 1, 'call'));
  assert.equal(g.hand.toAct, 2, 'BB still gets the option');
  assert.equal(E.legalActions(g, 2).minTo, 20);
  ok(E.act(g, 2, 'raise', 20));
  ok(E.act(g, 0, 'fold')); ok(E.act(g, 1, 'fold'));
  assert.equal(g.seats[2].stack, 770);
});

test('loans move chips, block mid hand, and repay', () => {
  const g = E.newGame();
  ['A', 'B', 'C'].forEach((n, i) => { g.seats[i] = E.newPlayer(n, 750); });
  g.seats[2].stack = 0; // C is broke
  ok(E.loan(g, 0, 2, 200));
  assert.equal(g.seats[0].stack, 550); assert.equal(g.seats[2].stack, 200);
  assert.deepEqual(g.loans, [{ lender: 'A', borrower: 'C', amount: 200 }]);
  ok(E.loan(g, 0, 2, 50));
  assert.equal(g.loans[0].amount, 250);
  g.dealer = 2;
  ok(E.startHand(g));
  assert.ok(E.loan(g, 1, 2, 10), 'blocked while both are in a hand');
  ok(E.act(g, 0, 'fold')); ok(E.act(g, 1, 'fold'));
  const cStack = g.seats[2].stack;
  ok(E.repay(g, 2, 'A', 100));
  assert.equal(g.loans[0].amount, 150);
  assert.equal(g.seats[2].stack, cStack - 100);
  g.seats[2].stack = 20;
  assert.ok(E.repay(g, 2, 'A', 100), 'cannot pay back more than you have');
  g.seats[2].stack = cStack - 100;
  ok(E.repay(g, 2, 'A', 9999)); // capped at what is owed
  assert.equal(g.loans.length, 0);
  assert.equal(g.seats.filter(Boolean).reduce((s, p) => s + p.stack, 0), 1500);
});

test('random play keeps chip total constant', () => {
  for (let trial = 0; trial < 300; trial++) {
    const n = 2 + (trial % 9);
    const g = table(Array.from({ length: n }, () => 100 + Math.floor(Math.random() * 900)));
    const start = total(g);
    for (let hand = 0; hand < 20 && E.canStartHand(g); hand++) {
      ok(E.startHand(g));
      let guard = 0;
      while (g.hand.status === 'betting' && guard++ < 500) {
        const s = g.hand.toAct;
        const l = E.legalActions(g, s);
        assert.ok(l, 'someone must be able to act');
        const r = Math.random();
        if (r < 0.15) ok(E.act(g, s, 'fold'));
        else if (r < 0.6) ok(E.act(g, s, l.canCheck ? 'check' : 'call'));
        else if (r < 0.9 && l.canRaise) ok(E.act(g, s, 'raise', l.minTo + Math.floor(Math.random() * 50)));
        else ok(E.act(g, s, 'allin'));
      }
      if (g.hand.status === 'showdown') {
        g.hand.pots.forEach((p, i) => { if (!p.winners) ok(E.award(g, i, [p.eligible[Math.floor(Math.random() * p.eligible.length)]])); });
      }
      assert.equal(g.hand.status, 'done');
      assert.equal(total(g), start, 'chips conserved');
    }
  }
});

test('default settings are a normal home tournament', () => {
  const g = E.newGame();
  assert.equal(g.settings.startStack, 750);
  assert.equal(g.settings.levelMinutes, 0);
  assert.equal(E.levelMsLeft(g), null);
  assert.deepEqual(E.blindsFor(g), { sb: 5, bb: 10 });
  assert.deepEqual(g.settings.chips.map(c => c.value), [5, 25, 100, 500, 1000]);
});

test('custom levels and chips are cleaned and used', () => {
  const g = E.newGame({ levels: [[25, 50], [50, 100], [5, 1]], chips: [{ value: 100, color: '#000000' }, { value: 25, color: 'bad' }] });
  assert.deepEqual(g.settings.levels, [[25, 50], [50, 100]]);
  assert.deepEqual(g.settings.chips.map(c => c.value), [25, 100]);
  E.setLevel(g, 9);
  assert.equal(g.level, 1);
});

test('split pot pays whole smallest chips', () => {
  const g = E.newGame({ levels: [[10, 20]], levelMinutes: 0 });
  ['A', 'B', 'C'].forEach((n, i) => { g.seats[i] = E.newPlayer(n, 1000); });
  g.dealer = 2;
  ok(E.startHand(g)); // btn A, sb B, bb C
  ok(E.act(g, 0, 'raise', 45)); ok(E.act(g, 1, 'call')); ok(E.act(g, 2, 'fold'));
  for (let i = 0; i < 3; i++) { ok(E.act(g, 1, 'check')); ok(E.act(g, 0, 'check')); }
  // pot 110 split two ways = 55 each, both multiples of 5
  ok(E.award(g, 0, [0, 1]));
  assert.equal(g.seats[0].stack % 5, 0); assert.equal(g.seats[1].stack % 5, 0);
  assert.equal(g.seats[0].stack + g.seats[1].stack + g.seats[2].stack, 3000);
});

console.log(`\n${passed} passed`);
