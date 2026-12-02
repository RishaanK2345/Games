import { createRound, step, pickEntity } from '../shared/sim.js';
const seed='700000', roster=['A','B','C','D','E','F'].map(name=>({name,human:false}));
const W=createRound({seed,size:16,anomalies:true,roster,entity:pickEntity(seed,6,-1)}); let n=0, tr=null, last=0;
while(!W.over&&n<6){ step(W,1/30); W.events.length=0;
  for(const s of W.survivors) if(s.alive&&s.camped&&s.state==='wander'&&!tr){ tr=s; }
  if(tr&&W.elapsed-last>1){ last=W.elapsed; const s=tr; console.log(W.elapsed.toFixed(0), s.name, s.state, 'path', s.path.length, 'pos', s.pos.x.toFixed(1), s.pos.z.toFixed(1), 'campT', s.campT.toFixed(1), 'think', s.think.toFixed(1), 'mode', s.mode, 'moving', s.moving, 'alive', s.alive); if(!s.alive||!s.camped){ tr=null; n++; } } }
