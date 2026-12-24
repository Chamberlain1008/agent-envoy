import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const {rows,total,elapsed_ms,delta} = JSON.parse(read('results.json'));
assert.equal(rows.length,4);
const cols=Object.keys(rows[0]);
assert.equal(read('samples.csv').trim(),[cols.join(','), ...rows.map(row=>cols.map(k=>row[k]).join(','))].join('\n'));
for (const [k,v] of Object.entries(total)) assert.equal(rows.reduce((n,r)=>n+r[k],0),v,k);
for (const r of rows) {
  assert.equal(Date.parse(r.reply_utc)-Date.parse(r.question_utc),r.room_ms);
  assert.equal(r.post_ms+r.wait_ms,r.active_ms);
  assert.equal(r.sender_args+r.sender_result,r.sender);
  assert.equal(r.peer_args+r.peer_result,r.peer);
  assert.equal(r.sender+r.peer,r.envoy);
  assert.equal(r.sender_cold+r.peer_cold,r.cold);
  assert.equal(r.peer_cold-r.peer,r.peer_reuse_net);
  assert.equal(r.envoy+r.wake,r.envoy_with_wake);
  assert.equal(r.evidence_bytes,r.sender_omitted_bytes);
}
assert.equal(delta.omittedBytes,total.sender_omitted_bytes);
assert.equal(delta.incremental,rows.length);
assert.deepEqual(rows.map(r=>r.peer_omitted_bytes),[0,1728,0,0]);
assert(Math.abs(elapsed_ms-total.active_ms-total.gap_ms)<=rows.length);
const pct=x=>(100*x).toFixed(1)+'%';
console.log({rounds:rows.length,wall_s:elapsed_ms/1000,active_s:total.active_ms/1000,manual:total.manual,envoy:total.envoy,extra:pct(total.envoy/total.manual-1),overheadShare:pct(1-total.manual/total.envoy),savedVSCold:pct(1-total.envoy/total.cold),withWake:total.envoy_with_wake});
