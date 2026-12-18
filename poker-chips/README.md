# Chip Stack

Poker chips without the chips. Deal real cards; this tracks stacks, the button, blinds (with a level timer), whose turn it is, bets, the pot and side pots.

- **Online:** host creates a table, up to 10 players join with the 4-letter code on their own laptops. Host can add players with no laptop and act for them, undo misclicks, fix stacks, rebuy, and pick winners at showdown.
- **One device:** type everyone's names in seat order and pass the laptop around. Runs fully in the browser.

Files: `engine.js` (all the poker rules, no networking), `server.js` (rooms over WebSocket + serves the page), `client.html` (the page). Run `npm run build` after editing `client.html` or `engine.js`; it writes `public/index.html` (served online) and `dist/one-device.html` (one-device only, for a Claude artifact). `npm test` runs the rules tests.

Render: web service, root `poker-chips`, build `npm install`, start `npm start`, free plan.
