import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const {rows,recovery}=JSON.parse(readFileSync(new URL('./results.json',import.meta.url),'utf8'));
const sum=(x,k)=>x.reduce((n,r)=>n+r[k],0);
const pct=(x,y)=>+(100*(x/y-1)).toFixed(2);
const med=(a,k)=>{let s=a.map(r=>r[k]).sort((a,b)=>a-b);return (s[Math.floor((a.length-1)/2)]+s[Math.floor(a.length/2)])/2};
const final=rows.filter(r=>r.source==='final');
const core=final.filter(r=>['b','c','d'].includes(r.group));
assert.equal(core.length,6);
assert.equal(new Set(rows.map(x=>x.group+'.'+x.round)).size,rows.length);
for(const r of rows){
 assert.equal(r.total,r.sender+(r.notice||0)+(r.peer||0)+(r.file||0));
 if(r.answered)assert(r.auto&&r.room_ms>0);
 if(!r.auto)assert.equal(r.room_ms,null);
}
for(const r of core.filter(r=>r.round===3)){
 assert(r.turn_gap_ms<1000);assert.equal(r.prior_answer_skipped,2);assert.equal(r.evidence_skipped,1477);
}
const coreRecovery=recovery.filter(r=>['b','c','d'].includes(r.group));
assert.equal(coreRecovery.length,3);
for(const sample of [rows.filter(r=>r.source==='pre'),rows.filter(r=>r.source==='v1'),core,final]){
 let success=sample.filter(r=>r.answered&&r.auto);
 console.log(sample.map(x=>x.group+x.round).join(' '),{success:success.length,n:sample.length,median_ms:med(success,'room_ms'),max_ms:Math.max(...success.map(r=>r.room_ms)),idle:sample.filter(r=>r.idle_ms>0).length,total:sum(sample,'total')});
}
for(const x of [core,...[1,3].map(n=>core.filter(r=>r.round===n))]){
 let now=sum(x,'total'),manual=sum(x,'manual'),split=sum(x,'old_split'),combined=sum(x,'old_combined');
 console.log({n:x.length,now,manual,split,combined,overhead:pct(now,manual),share:-pct(manual,now),vsSplit:pct(now,split),vsCombined:pct(now,combined),median:med(x,'room_ms')});
}
console.log({resume:sum(coreRecovery,'resume'),full:sum(coreRecovery,'full'),change:pct(sum(coreRecovery,'resume'),sum(coreRecovery,'full'))});

const record=JSON.parse(readFileSync(new URL('./results.json',import.meta.url),'utf8'));
assert.equal(record.late.identical,true);assert.equal(record.late.stale,'CONTEXT_MISMATCH');
assert.equal(final.length,10);assert(final.every(x=>x.auto&&x.answered));
const csv=readFileSync(new URL('./samples.csv',import.meta.url),'utf8').trimEnd().split('\n');
const keys=csv.shift().split(',');
assert.deepEqual(csv,rows.map(x=>keys.map(k=>x[k]??'').join(',')));
assert.equal(sum(final,'total')+record.interruption_recovery_tokens,17853);
assert.equal(sum(final,'manual'),10376);
console.log('verified');
