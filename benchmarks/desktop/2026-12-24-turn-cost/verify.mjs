import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const json=name=>JSON.parse(readFileSync(new URL(name,import.meta.url),'utf8'));
const {rows,comparison,integrity}=json('results.json');
const summarize=(rows)=>{
 const sum=(a,k)=>a.reduce((t,r)=>t+r[k],0),med=(a,k)=>{const s=a.map(r=>r[k]).sort((x,y)=>x-y);return(s[(s.length-1)>>1]+s[s.length>>1])/2};
 const groups={short:r=>r.kind==='short'&&!r.timeout,two:r=>r.kind==='two',first:r=>r.kind==='two'&&r.round===1,follow:r=>r.kind==='two'&&r.round===3,cold:r=>r.kind==='cold'};
 const pct=(a,b)=>+(100*(a/b-1)).toFixed(1);
 let out={};for(const [k,test] of Object.entries(groups)){
 const a=rows.filter(test),old=a.filter(r=>r.source==='before'),now=a.filter(r=>r.source==='after');
 if(!a.length)continue;
 function stat(b){if(!b.length)return;
 let manual=sum(b,'manual'),before=sum(b,'before'),after=sum(b,'after');
 return {n:b.length,manual,before,after,overBefore:before-manual,overAfter:after-manual,pct:pct(after,before),extraDiff:pct(after-manual,before-manual),excessAfter:pct(after,manual),excessBefore:pct(before,manual),room_ms:med(b,'room_ms'),tool_ms:med(b,'tool_ms'),timeouts:b.filter(x=>x.timeout).length}}
 out[k]={old:stat(old),now:stat(now)}
 }
 return out
};
assert.deepEqual(JSON.parse(JSON.stringify(summarize(rows))),comparison);
assert.equal(new Set(rows.map(r=>r.id+r.round)).size,rows.length);
for (const r of rows){
 assert(r.completed&&r.room_ms>0&&r.tool_ms>0);
 assert.equal(r.before,r.sender+r.beforePeer+r.wakeBefore);
 assert.equal(r.after,r.sender+r.afterPeer+r.wakeAfter);
 if(r.reuse)assert.equal(r.round,3);
}
const old=json('../2026-12-24-wake-recovery/results.json').rows;
for(const a of rows.filter(r=>r.kind==='two'&&r.source==='before')){
 const b=old.find(r=>r.group===a.id&&r.round===a.round);
 assert.equal(a.before,b.total);assert.equal(a.room_ms,b.room_ms);assert.equal(a.manual,b.manual);
}
const csv=readFileSync(new URL('samples.csv',import.meta.url),'utf8').trim().split('\n');
assert.equal(csv.length,rows.length+1);
assert.deepEqual(csv.slice(1),rows.map(r=>csv[0].split(',').map(k=>r[k]??'').join(',')));
assert(integrity.orderVerified&&integrity.oldGuard==='SESSION_CHANGED'&&integrity.sameFull);
console.log('OK',rows.length,'samples');console.table(Object.entries(comparison).map(([group,{old,now}])=>({group,sameTextBefore:old?.before,sameTextAfter:old?.after,oldMedianMs:old?.room_ms,nowMedianMs:now?.room_ms,liveAfter:now?.after})));
const live=[...rows.filter(r=>r.source==='after'),...integrity.postFix,...integrity.finalSmoke];
const two=live.filter(x=>x.kind==='two');
const sum=(a,k)=>a.reduce((v,r)=>v+r[k],0);
assert.equal(live.length,16);assert.equal(live.filter(x=>x.timeout).length,2);
assert.equal(sum(live,'after')+integrity.coldRestoreExtra,19682);
assert.equal(sum(two,'after'),13814);assert.equal(sum(two,'manual'),9146);
assert.equal(two.filter(x=>x.reuse).length,5);
assert.equal(integrity.usage.turnRestores,1);assert.equal(integrity.coldGapMs,329519);
assert.deepEqual(integrity.reviews.map(r=>r.bytes),[8213,9372]);

