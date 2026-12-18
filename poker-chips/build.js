// Builds the two pages from client.html + engine.js:
//   public/index.html   online + one-device (served by server.js on Render)
//   dist/one-device.html  one-device only (for a Claude artifact, which can't reach the server)
import fs from 'node:fs';
const engine = fs.readFileSync(new URL('./engine.js', import.meta.url), 'utf8').replace(/^export /gm, '');
const tpl = fs.readFileSync(new URL('./client.html', import.meta.url), 'utf8');
const make = online => tpl.replace('/*ENGINE*/', () => engine).replace('/*ONLINE*/', String(online));
fs.mkdirSync(new URL('./public/', import.meta.url), { recursive: true });
fs.mkdirSync(new URL('./dist/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('./public/index.html', import.meta.url), make(true));
fs.writeFileSync(new URL('./dist/one-device.html', import.meta.url), make(false));
console.log('built public/index.html and dist/one-device.html');
