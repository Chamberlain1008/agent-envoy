import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const read = file=>JSON.parse(readFileSync(new URL(file,import.meta.url)))
const rows=read('samples.json'),idle=read('idle.json'),fixtures=read('fixtures.json')
const recompute = (rows, idle) => {
 const ok = (yes, why) => { if (!yes) throw Error(why) }
 const median = a => {
   const x = [...a].sort((a,b)=>a-b), n=x.length
   return n ? (x[(n-1)>>1]+x[n>>1])/2 : null
 }
 const sum = (a,key) => a.reduce((s,r)=>s+r[key],0)
 const calc = a => {
   const steps = a.flatMap(x=>x.gen)
   return { n:a.length, pass:a.filter(x=>x.pass).length, reuse:a.filter(x=>x.reuse).length, timeout:a.filter(x=>x.timeout).length,
     manual:sum(a,'manual'), transfer:sum(a,'text'), totalMs:sum(a,'ms'), medianMs:median(a.map(x=>x.ms)), maxMs:Math.max(0,...a.map(x=>x.ms)),
     medianIdleMs:median(a.map(x=>x.idle)), busyMedianMs:median(a.filter(x=>x.idle>0).map(x=>x.idle)), idleMs:sum(a,'idle'),
     input:sum(steps,'input'), output:sum(steps,'output'), cache:sum(steps,'cache'), zeroCacheSteps:steps.filter(x=>!x.cache).length }
 }
 const key = x => x.sample+'-'+x.turn
 const old = rows.filter(x=>x.version==='before'), now = rows.filter(x=>x.version==='after')
 ok(old.length===15&&now.length===15,'missing samples')
 for (const part of [old,now]) {
   ok(new Set(part.map(key)).size===15,'duplicates')
   for (const r of part) {
     ok(r.sender+r.peer+r.wake===r.text&&r.ms>=r.idle,'count')
     if(r.turn===2)ok(part.some(t=>t.sample===r.sample&&t.turn===1),'orphan')
   }
 }
 const pairs=old.map(x=>[x,now.find(y=>key(x)===key(y))])
 ok(pairs.every(p=>p[1]),'mismatch')
 const matched=pairs.filter(p=>p.every(x=>x.complete&&x.gen.length===2&&x.gen.every(g=>g.model===1556)))
 const report=p=>({before:calc(p.map(x=>x[0])),after:calc(p.map(x=>x[1]))})
 const ms=ver=>median(idle.filter(v=>v.version===ver).map(v=>v.lagMs))
 ok(idle.length===12&&idle.every(v=>v.lagMs>=0),'fixture')
 return {
   all:report(pairs), matched:report(matched),excluded:pairs.filter(x=>!matched.includes(x)).map(p=>key(p[0])),
   warm:report(matched.filter(p=>p.every(x=>x.gen.every(g=>g.cache>0)))),
   short:report(matched.filter(([x])=>'def'.includes(x.sample))),
   open:report(matched.filter(([x])=>'abc'.includes(x.sample)&&x.turn===1)),
   largeFollow:report(matched.filter(([x])=>'abc'.includes(x.sample)&&x.turn===2)),
   mediumOpen:report(matched.filter(([x])=>x.sample.startsWith('medium-')&&x.turn===1)),
   mediumFollow:report(matched.filter(([x])=>x.sample.startsWith('medium-')&&x.turn===2)),
   steady:report(matched.filter(p=>p.every(x=>!x.timeout))),
   repeated:report(matched.filter(([x])=>x.turn===2)),
   sameTrace:{before:sum(old,'text'),after:sum(old,'reprojected'),mediumBefore:sum(old.filter(r=>r.sample.startsWith('medium')&&r.turn===2),'text'),mediumAfter:sum(old.filter(r=>r.sample.startsWith('medium')&&r.turn===2),'reprojected')},
   signalLagMs:[ms('before'),ms('work')]
 }
}
assert.equal(fixtures.length,18)
for(const {version,sample,turns} of fixtures){
  let code
  for(const [i,t] of turns.entries()){
    const x=rows.find(r=>r.version===version&&r.sample===sample&&r.turn===i+1)
    assert.equal(t.answer,x.answer)
    assert.equal(t.reuse,x.reuse)
    const data=JSON.parse(t.prompt.slice(t.prompt.indexOf('{')))
    assert.deepEqual(data.fields,t.changes)
    const answer=t.answer.trim().replaceAll('不能','否')
    let pass=answer==='3次，1 KiB'
    const n='abc'.indexOf(sample.at(-1))
    if(n>=0){
      const total=[37,41,45][n],cap=[10,12,13][n],tag=(sample.startsWith('medium')?['槐62','石51','栖03']:['岚47','屿83','杉29'])[n]
      const fields=i?[tag,total,16,cap,Math.ceil(total/cap),total%cap,2*cap,'否','否','否']:[tag,total,16,Math.ceil(total/16),total%16,'否']
      const parts=answer.split('|'),current=parts.pop()
      if(!i)code=current
      pass=current?.length===4&&code===current&&[...fields,'甲建议续读，乙要求重选'].join('|')===parts.join('|')
    }
    assert.equal(pass,x.pass)
  }
}
const result=recompute(rows,idle)
assert.deepEqual(result,read('summary.json'))
const {estimate,usage}=read('diagnostics.json')
const eligible=rows.filter(r=>r.version==='after'&&r.gen.length===2&&r.gen.every(g=>g.model===1556))
assert.equal(usage.turnReplies,15)
assert.equal(estimate.windows,eligible.length)
for(const k of ['input','output','cache'])assert.equal(estimate[k==='cache'?'cacheRead':k],eligible.flatMap(x=>x.gen).reduce((a,b)=>a+b[k],0))
console.log('Verified',rows.length,'live samples,',result.matched.before.n,'matched pairs,',idle.length,'idle fixtures')
