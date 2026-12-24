import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const read=f=>readFileSync(new URL(f,import.meta.url),'utf8');
const {measurements,runs,slices}=JSON.parse(read('results.json'));
const csv=rows=>[Object.keys(rows[0]).join(','),...rows.map(o=>Object.values(o).join(','))].join('\n')+'\n';
assert.equal(read('samples.csv'),csv(measurements));
assert.equal(read('runs.csv'),csv(runs));
const sum=(a,k)=>a.reduce((n,r)=>n+r[k],0);
for(const r of measurements){
  assert.equal(r.sender+r.peer,r.tools);
  assert.equal(r.tools+r.wake,r.with_wake);
}
for(const r of runs){
  const rows=measurements.filter(x=>x.actual&&x.key.startsWith(r.group));
  assert.equal(rows.length,r.rounds);
  assert.equal(sum(rows,'tools')+(r.group==='file'?slices[0].tokens:0),r.tools);
  assert.equal(sum(rows,'room_ms'),r.room_ms);
  assert.equal(sum(rows,'actual_notification_estimate'),r.notice);
  assert.equal(Date.parse(r.last)-Date.parse(r.first),r.elapsed_ms);
  assert.equal(rows.filter(x=>x.delivery==='notified').length,r.auto);
  if(r.manual)assert.equal(sum(rows,'manual'),r.manual);
}
assert.equal(slices.length,6);
for(const s of slices)assert(s.verified&&s.bounds.length===s.n&&s.bounds.at(-1)===18103);
for(const group of ['old','auto']){
  const select=v=>measurements.filter(r=>r.key.startsWith(group)&&r.version===v);
  const before=select('before'),after=select('work');
  for(const k of ['tools','with_wake'])console.log(group,k,sum(before,k),sum(after,k),((1-sum(after,k)/sum(before,k))*100).toFixed(1)+'%');
}
