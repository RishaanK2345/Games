import { Client } from '@colyseus/sdk';
import { keyFor, WINDOW_MS } from '../server/admin.js';
const w=Math.floor(Date.now()/WINDOW_MS), KEY=keyFor('test-secret-123',w), OLD=keyFor('test-secret-123',w-1), STALE=keyFor('test-secret-123',w-2);
console.log('current key', KEY, '| previous window', OLD);
const c=new Client('ws://localhost:2567'), wait=ms=>new Promise(r=>setTimeout(r,ms)), on=r=>{ for(const t of ['lobby','start','s','ev','fix','games']) r.onMessage(t,()=>{}); };
// wrong / expired keys
for (const [k,label] of [['WRONG1','wrong key'],[STALE,'key from an hour ago']]) { try{ await c.joinOrCreate('admin',{key:k}); console.log(label,': LET IN (bad)'); }catch(e){ console.log(label,': refused ✓'); } }
const A=await c.joinOrCreate('admin',{key:OLD}); let games=null; A.onMessage('games',g=>games=g); console.log('previous-window key: accepted ✓');
// a full lobby of 6
const P=[]; for(let i=0;i<6;i++){ const r=await c.joinOrCreate('level0',{code:'7777',name:'P'+i,v:35}); on(r); P.push(r); }
await wait(2200); console.log('admin sees:', JSON.stringify(games));
try{ const x=await c.joinOrCreate('level0',{code:'7777',name:'Extra',v:35}); console.log('7th normal player: LET IN (bad)'); x.leave(); }catch(e){ console.log('7th normal player: refused ✓ ('+e.message+')'); }
const AD=await c.joinOrCreate('level0',{code:'7777',v:35,admin:KEY}); let L=null; AD.onMessage('lobby',x=>L=x); for(const t of ['start','s','ev','fix']) AD.onMessage(t,()=>{}); AD.send('hello'); await wait(300);
console.log('admin in full lobby -> watching:', L.watchers.includes(AD.sessionId), '| players', L.players.filter(p=>!p.bot).length);
P[5].leave(); await wait(400); console.log('a player leaves -> admin seated as', JSON.stringify(L.players.find(p=>p.key===AD.sessionId)&&L.players.find(p=>p.key===AD.sessionId).name));
try{ await c.joinOrCreate('level0',{code:'7777',v:35,admin:'BADKEY'}); console.log('bad admin key into room: LET IN (bad)'); }catch(e){ console.log('bad admin key into room: refused ✓'); }
for(const r of [...P.slice(0,5),AD,A]) r.leave(); await wait(200); process.exit(0);
