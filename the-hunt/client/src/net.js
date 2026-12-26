// Connection to the game server (Colyseus).
//
// Which server: ?server=wss://... in the URL wins, then VITE_SERVER_URL set at
// build time (see README), then a local server on port 2567 when you're
// running on localhost. Empty means "no server": online mode is disabled.
import { Client } from '@colyseus/sdk';

const q = new URLSearchParams(location.search);
export const SERVER_URL = q.get('server') || import.meta.env.VITE_SERVER_URL ||
  (['localhost', '127.0.0.1'].includes(location.hostname) ? `ws://${location.hostname}:2567` : '');

let client = null;

/** Free hosting puts the server to sleep when nobody's playing; any request wakes it (~30-60 s).
    Poke it as soon as the page opens so it's awake by the time someone joins. */
export function wakeServer() {
  if (!SERVER_URL) return;
  try { fetch(SERVER_URL.replace(/^ws/, 'http'), { mode: 'no-cors', cache: 'no-store' }).catch(() => {}); } catch (e) { /* ignore */ }
}
/** Can this browser reach the server over plain HTTP? 'ok' = yes, 'blocked' = refused straight away
    (network filter / blocked site), 'slow' = no answer yet (probably still waking up). */
export async function probeServer(ms = 12000) {
  if (!SERVER_URL) return 'blocked';
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try { await fetch(SERVER_URL.replace(/^ws/, 'http'), { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }); return 'ok'; }
  catch (e) { return ctl.signal.aborted ? 'slow' : 'blocked'; }
  finally { clearTimeout(t); }
}
/** the server answered matchmaking but the live WebSocket never opened (blocked by a filter/firewall) */
export const isSocketFail = e => !!e && !e.message && (!e.code || (e.code >= 1000 && e.code < 1016));
/** true for "couldn't reach the server" errors (asleep / waking / network), as opposed to e.g. an old game version */
export const isNetworkError = e => isSocketFail(e) || /fetch|network|load failed|ECONN|timed? ?out|50[234]|socket|offline/i.test(String(e && e.message || e));

/** the public game list */
export async function joinBrowse() {
  if (!SERVER_URL) throw new Error('No game server is set up for this site yet.');
  client = client || new Client(SERVER_URL);
  return client.joinOrCreate('browse', {});
}
/** the admin's live list of games (needs the current admin key) */
export async function joinAdmin(key) {
  if (!SERVER_URL) throw new Error('No game server is set up for this site yet.');
  client = client || new Client(SERVER_URL);
  return client.joinOrCreate('admin', { key });
}
/** join the room with this code, or create it if nobody has */
export async function joinRoom(code, opts) {
  if (!SERVER_URL) throw new Error('No game server is set up for this site yet.');
  client = client || new Client(SERVER_URL);
  return client.joinOrCreate('level0', { code, ...opts });
}
