import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {estimate} from './context-cost.mjs';

test('cost is opt-in, local, bounded, numeric, skips ambiguous and missing samples',t=>{
 const home=mkdtempSync(join(tmpdir(),'envoy-meter-')),id=randomUUID();
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const root=join(home,'.gemini/antigravity/conversations');
 mkdirSync(root,{recursive:true});
 const db=new DatabaseSync(join(root,id+'.db'));
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB)');
 const add=(ts,model=5)=>db.prepare('INSERT INTO steps(step_type,metadata) VALUES(15,?)')
   .run(Buffer.from([10,2,8,ts,74,8,8,model,16,80,24,13,40,32]));
 const windows=[{begin:1000,read:2500,end:4000}];
 assert.equal(estimate(id,windows,home).status,'UNAVAILABLE');
 add(2);add(3);add(5);add(6);add(7,6);
 assert.deepEqual(estimate(id,[...windows,{begin:5500,read:6500,end:8000}],home),
    {status:'ESTIMATE',windows:1,excluded:1,input:160,output:26,cacheRead:64,peakInput:80,
     cache:{steps:2,withRead:2,allWarmWindows:1,joinedWindows:0,joinedWithRead:0}});
 db.prepare('INSERT INTO steps(step_type,metadata) VALUES(15,?)').run(Buffer.from([10,2,8,9]));
 const past=estimate(id,[{...windows[0],joined:true}],home);
 assert.equal(past.cache.joinedWindows,1);assert.equal(past.cache.joinedWithRead,2);
 add(10);
 assert.equal(estimate(id,[{begin:8500,read:9500,end:10500}],home).status,'UNAVAILABLE');
 const overlaps=[{begin:5400,read:6500,end:8100},{begin:4800,read:5200,end:5500}];
 const subset=estimate(id,[...overlaps,...windows,{begin:8900,read:8600,end:8700}],home);
 assert.equal(subset.windows,1);assert.equal(subset.excluded,3);
 assert.equal(estimate(id,[{begin:1000,read:2500,end:5000}],home).status,'UNAVAILABLE');
 assert.equal(estimate(id,[],home).status,'UNAVAILABLE');
 assert.equal(estimate(randomUUID(),windows,home).status,'UNAVAILABLE');
 db.exec("INSERT INTO steps(step_type,metadata) VALUES(15,X'FFFF')");
 assert.equal(estimate(id,windows,home).status,'UNAVAILABLE');
 db.close();
});

test('no cache read and mixed-cache windows are distinct from missing telemetry',t=>{
 const home=mkdtempSync(join(tmpdir(),'envoy-mixed-')),id=randomUUID();
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const root=join(home,'.gemini/antigravity/conversations');
 mkdirSync(root,{recursive:true});
 const db=new DatabaseSync(join(root,id+'.db'));
 db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,metadata)');
 for(const [ts,cache] of [[2,0],[3,20],[5,0],[6,0]])
   db.prepare('INSERT INTO steps(step_type,metadata) VALUES(15,?)')
    .run(Buffer.from([10,2,8,ts,74,8,8,6,16,80,24,13,40,cache]));
 db.close();
 const r=estimate(id,[{begin:1000,read:2500,end:4000,joined:true},{begin:4100,read:5300,end:7000}],home);
 assert.deepEqual(r.cache,{steps:4,withRead:1,allWarmWindows:0,joinedWindows:1,joinedWithRead:1});
});
