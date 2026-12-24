import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const {samples,extras,fixtures,summary}=JSON.parse(readFileSync(new URL('./results.json',import.meta.url)))
const calc=(rows)=>{let summary={};for(let scope of ['short','first','follow','twoturn','all']){let res={};for(let path of ['CLI','Envoy']){
let r=rows.filter(x=>x.path===path&&(scope==='short'?x.sample>'c':scope==='first'?x.sample<='c'&&x.turn===1:scope==='follow'?x.turn===2:scope==='twoturn'?x.sample<='c':true));let sum=k=>r.reduce((t,x)=>t+(x[k]||0),0);let times=[...new Set(r.map(x=>x.sample))].map(id=>r.filter(x=>x.sample===id).reduce((t,x)=>t+x.ms,0)).sort((a,b)=>a-b);
res[path]={turns:r.length,text:sum('text'),plain:sum('plain'),ms:sum('ms'),med:times[Math.floor(times.length/2)],input:sum('input'),output:sum('output'),total:sum('input')+sum('output'),cache:sum('cache'),idle:sum('idleMs')}}
let a=res.CLI,b=res.Envoy;summary[scope]={...res,deltaPct:+((b.text/a.text-1)*100).toFixed(1),vsPlainPct:+((b.text/b.plain-1)*100).toFixed(1),timePct:+((b.ms/a.ms-1)*100).toFixed(1)}}
return summary}
assert.deepEqual(calc(samples),summary)
assert.equal(samples.length,18)
assert.equal(new Set(samples.map(x=>[x.path,x.sample,x.turn].join('-'))).size,18)
const recall=[]
for(const [id,fs] of Object.entries(fixtures)){
  for(const path of ['CLI','Envoy']){
    const ss=samples.filter(x=>x.sample===id&&x.path===path)
    assert.equal(ss.length,fs.length)
    let mark,acc=0
    for(const [j,f] of fs.entries()){
      const s=ss[j]
      assert.equal(s.turn,j+1)
      assert(s.pass&&s.ms>0)
      for(const key of ['input','output','cache','thinking'])assert.equal(s[key],s.telemetry.reduce((a,x)=>a+x[key],0))
      if(path==='CLI'){
        assert.equal(s.text,2*(s.request+s.answer))
        acc+=s.input+s.output
        assert.equal(acc,s.cliCumulative)
      }else{
        assert.equal(s.text,s.sender+s.peer+s.wake)
        assert.equal(s.reuse,j===1)
        assert.equal(s.telemetry.length,3)
      }
      const answer=(path==='CLI'?f.cliAnswer:f.envoyAnswer).trim().replaceAll('不能','否')
      if(fs.length===1){assert.equal(answer,'3次，1 KiB');continue}
      const i='abc'.indexOf(id),n=[37,41,45][i],cap=[10,12,13][i],tag=['岚47','屿83','杉29'][i]
      const expected=j?[tag,n,16,cap,Math.ceil(n/cap),n%cap,2*cap,'否','否','否']:[tag,n,16,Math.ceil(n/16),n%16,'否']
      const parts=answer.split('|'),code=parts.pop()
      if(!j)mark=code
      assert.equal(code.length,4)
      assert.equal(mark,code)
      assert.equal(parts.join('|'),[...expected,'甲建议续读，乙要求重选'].join('|'))
      if(j&&path==='Envoy')recall.push([tag,n,cap,mark].join('|'))
    }
  }
}
assert.equal(extras.crossRoom.answer.trim(),recall.join('\n'))
const q=extras.codexQueue,t=Date.parse
assert.equal(q.map(x=>x.order).join(''),'ABCDE')
q.forEach((x,i)=>assert(t(x.queued)<=t(x.start)&&t(x.start)<t(x.complete)&&(!i||t(q[i-1].complete)<=t(x.start))))
assert(t(q[3].start)<t(q[4].queued)&&t(q[4].queued)<t(q[3].complete))
assert(extras.desktopAddressing.length===2&&extras.desktopAddressing.every(x=>x.exit!==0&&x.desktopStepsBefore===x.desktopStepsAfter))
console.log('PASS 18 observations, 6 follow-ups, 12 recall fields, 5 ordered turns, 2 negative routing tests')
