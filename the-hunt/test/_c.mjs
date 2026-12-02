import { createRound, step, pickEntity } from '../shared/sim.js';
let ev=0, campedT=0, botT=0, inVentCamped=0, states={};
for (let i=0;i<15;i++){ const seed=String(700000+i*7919), roster=['A','B','C','D','E','F'].map(name=>({name,human:false}));
  const W=createRound({seed,size:16,anomalies:true,roster,entity:pickEntity(seed,6,-1)});
  while(!W.over){ step(W,1/30); for(const e of W.events) if(e.t==='camp') ev++; W.events.length=0;
    for(const s of W.survivors) if(s.alive){ botT+=1/30; if(s.camped){ campedT+=1/30; if(s.inVent) inVentCamped+=1/30; states[s.state]=(states[s.state]||0)+1/30; } } } }
console.log('camp events/round', (ev/15).toFixed(1), '| % of alive time revealed', (100*campedT/botT).toFixed(1), '| of that in vents', (100*inVentCamped/campedT).toFixed(0)+'%', JSON.stringify(Object.fromEntries(Object.entries(states).map(([k,v])=>[k,Math.round(v)]))));
