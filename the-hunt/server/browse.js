// Public game list: everyone on the menu can see public games and join one with a free slot.
// Private games (the default) never show up here; you need the room code.
import { Room } from '@colyseus/core';

export class BrowseRoom extends Room {
  static games = null;   // set by index.js: () => [GameRoom, ...]
  onCreate() { this.setSimulationInterval(() => {}, 1000); this.clock.setInterval(() => this.push(), 2000); }
  onJoin(c) { this.push(c); }
  push(only) {
    const list = (BrowseRoom.games ? BrowseRoom.games() : []).filter(r => r.settings && r.settings.public && r.humans.length).map(r => {
      const host = r.humans.find(h => h.host);
      return { code: r.code, host: host ? host.name : '?', players: r.humans.length, phase: r.phase, size: r.settings.size,
        timeLeft: r.W ? Math.max(0, Math.round(r.W.timeLeft)) : null };
    });
    if (only) only.send('games', list); else this.broadcast('games', list);
  }
}
