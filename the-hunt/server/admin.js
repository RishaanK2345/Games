// Admin access. The key is never stored anywhere: it's worked out from ADMIN_SECRET (an environment
// variable on the server only, never in the game code or the repo) and the current 30-minute window,
// so it changes every half hour. The previous window's key also works, so a key is good for 30-60 min.
// With no ADMIN_SECRET set, admin access is simply off.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Room } from '@colyseus/core';

export const WINDOW_MS = 30 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L
export function keyFor(secret, windowIndex) {
  const h = createHmac('sha256', secret).update('hunt-admin:' + windowIndex).digest();
  let k = ''; for (let i = 0; i < 6; i++) k += ALPHABET[h[i] % ALPHABET.length]; return k;
}
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function isAdminKey(key) {
  const secret = process.env.ADMIN_SECRET; if (!secret || typeof key !== 'string') return false;
  const k = key.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''), w = Math.floor(Date.now() / WINDOW_MS);
  return same(k, keyFor(secret, w)) || same(k, keyFor(secret, w - 1));
}
/** checks a key, slowing down wrong guesses so the key can't be brute-forced */
export async function checkAdmin(key) {
  if (isAdminKey(key)) return true;
  await new Promise(r => setTimeout(r, 1200)); return false;
}

/** The admin's live list of every game on the server. */
export class AdminRoom extends Room {
  static games = null;   // set by index.js: () => [GameRoom, ...]
  async onAuth(c, o) { if (!(await checkAdmin(o && o.key))) throw new Error('Wrong or expired admin key'); return true; }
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
