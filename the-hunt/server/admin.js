// Admin access. The key is a fixed value stored in the ADMIN_KEY environment variable on the server only
// (never in the game code or the repo). It stays the same until it's changed there.
// With no ADMIN_KEY set, admin access is simply off.
import { timingSafeEqual } from 'node:crypto';
import { Room } from '@colyseus/core';

const norm = k => String(k || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function isAdminKey(key) {
  const real = norm(process.env.ADMIN_KEY); if (!real || typeof key !== 'string') return false;
  return same(norm(key), real);
}
/** checks a key, slowing down wrong guesses so the key can't be brute-forced */
export async function checkAdmin(key) {
  if (isAdminKey(key)) return true;
  await new Promise(r => setTimeout(r, 1200)); return false;
}

/** The admin's live list of every game on the server. */
export class AdminRoom extends Room {
  static games = null;   // set by index.js: () => [GameRoom, ...]
  async onAuth(c, o) { if (!(await checkAdmin(o && o.key))) throw new Error('Wrong admin key'); return true; }
  onCreate() { this.setSimulationInterval(() => {}, 1000); this.clock.setInterval(() => this.push(), 2000); }
  onJoin(c) { this.push(c); }
  push(only) {
    const list = (AdminRoom.games ? AdminRoom.games() : []).map(r => ({
      code: r.code, phase: r.phase, round: r.round,
      players: r.humans.map(h => h.name), watching: (r.watchers || []).length,
      timeLeft: r.W ? Math.max(0, Math.round(r.W.timeLeft)) : null,
      anomaly: r.W && r.W.anomaly && r.W.anomaly.name ? r.W.anomaly.name : null }));
    if (only) only.send('games', list); else this.broadcast('games', list);
  }
}
