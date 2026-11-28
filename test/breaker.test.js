import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateInput, replayTrace, breakerPlan, previewInput, requestFor, hash, POLICY_HASH } from '../src/model.js';
import { CONFIG, id } from '../src/mock.js';
const example=JSON.parse(await readFile(new URL('../examples/trace.json',import.meta.url),'utf8'));
const profile={id:'test',label:'Test',reference:'Documented fixture',failureThreshold:2,cooldownMs:10,probeSuccesses:2};
const input=(events,overrides={})=>({...structuredClone(example),attempts:events.map(([atMs,outcome],i)=>({id:`request-${i}`,atMs,outcome})),profiles:[{...profile,...overrides}]});
const replay=(events,overrides={})=>replayTrace(input(events,overrides),'test');
const closed={mode:'closed',failureStreak:0,probeStreak:0,openUntilMs:null};

test('closed successes reset consecutive failures and the threshold opens on equality',()=>{
  const r=replay([[0,'failure'],[1,'success'],[2,'failure'],[3,'failure']]);
  assert.deepEqual(r.rows.map(x=>x.after.failureStreak),[1,0,1,0]);
  assert.deepEqual(r.finalState,{mode:'open',failureStreak:0,probeStreak:0,openUntilMs:13});
  assert.deepEqual(r.rows[3].transitions,[{from:'closed',to:'open',reason:'failure_threshold'}]);
  assert.equal(r.counts.failures,3);assert.equal(r.counts.successes,1);
});
test('blocked outcomes do not consume success or failure or extend the deadline',()=>{
  const a=replay([[0,'failure'],[1,'failure'],[2,'failure'],[10,'success']]);
  assert.deepEqual(a.rows.slice(2).map(x=>x.admission),['blocked','blocked']);
  for(const row of a.rows.slice(2)){assert.equal(row.appliedOutcome,null);assert.deepEqual(row.before,row.after);assert.deepEqual(row.transitions,[]);}
  assert.equal(a.counts.failures,2);assert.equal(a.counts.successes,0);assert.equal(a.finalState.openUntilMs,11);
  const b=replay([[0,'failure'],[1,'failure'],[2,'success'],[10,'failure']]);
  assert.deepEqual(a.finalState,b.finalState);assert.deepEqual(a.counts,b.counts);
});
test('deadline equality permits a probe and one millisecond earlier blocks',()=>{
  const r=replay([[10,'failure'],[19,'success'],[20,'success']],{failureThreshold:1});
  assert.equal(r.rows[1].admission,'blocked');assert.equal(r.rows[2].admission,'probe');
  assert.deepEqual(r.rows[2].transitions,[{from:'open',to:'half_open',reason:'cooldown_elapsed'}]);
  assert.deepEqual(r.finalState,{mode:'half_open',failureStreak:0,probeStreak:1,openUntilMs:null});
});
test('successful probes close exactly at the selected recovery count',()=>{
  const r=replay([[0,'failure'],[10,'success'],[10,'success'],[10,'failure']],{failureThreshold:1});
  assert.deepEqual(r.rows.map(x=>x.admission),['normal','probe','probe','normal']);
  assert.deepEqual(r.rows[2].after,closed);assert.equal(r.rows[2].transitions[0].reason,'probe_threshold');
  assert.equal(r.counts.closings,1);assert.equal(r.counts.openings,2);
});
test('failed probe immediately reopens and resets the probe streak',()=>{
  const r=replay([[0,'failure'],[10,'success'],[11,'failure'],[20,'success'],[21,'success']],{failureThreshold:1});
  assert.equal(r.rows[2].after.mode,'open');assert.equal(r.rows[2].after.openUntilMs,21);assert.equal(r.rows[2].after.probeStreak,0);
  assert.equal(r.rows[2].transitions[0].reason,'probe_failure');assert.equal(r.rows[3].admission,'blocked');assert.equal(r.finalState.probeStreak,1);
});
test('the first expired-open attempt may enter half-open and reopen in the same row',()=>{
  const r=replay([[0,'failure'],[100,'failure']],{failureThreshold:1});
  assert.deepEqual(r.rows[1].transitions,[{from:'open',to:'half_open',reason:'cooldown_elapsed'},{from:'half_open',to:'open',reason:'probe_failure'}]);
  assert.equal(r.finalState.openUntilMs,110);assert.equal(r.counts.probe,1);assert.equal(r.counts.openings,2);
});
test('one successful probe may enter half-open and close in the same row',()=>{
  const r=replay([[0,'failure'],[10,'success']],{failureThreshold:1,probeSuccesses:1});
  assert.deepEqual(r.rows[1].transitions,[{from:'open',to:'half_open',reason:'cooldown_elapsed'},{from:'half_open',to:'closed',reason:'probe_threshold'}]);
  assert.deepEqual(r.finalState,closed);assert.equal(r.counts.probe,1);
});
test('equal timestamps retain input order rather than sorting outcomes',()=>{
  const a=replay([[0,'failure'],[0,'success']],{failureThreshold:1});
  const b=replay([[0,'success'],[0,'failure']],{failureThreshold:1});
  assert.deepEqual(a.rows.map(x=>x.admission),['normal','blocked']);assert.deepEqual(b.rows.map(x=>x.admission),['normal','normal']);
  assert.equal(a.counts.successes,0);assert.equal(b.counts.successes,1);
});
test('no autonomous timer or wall-clock mutation occurs after the final attempt',()=>{
  const source=input([[1000,'failure']],{failureThreshold:1}),a=replayTrace(source,'test');
  assert.equal(a.asOfMs,1000);assert.equal(a.finalState.mode,'open');assert.equal(a.finalState.openUntilMs,1010);
  assert.deepEqual(replayTrace(source,'test'),a);assert.equal(a.replayOnly,true);assert.equal(a.downstreamCallsMade,0);assert.equal(a.sourceChanged,false);
});
test('upper timestamp and cooldown bounds preserve an exact extended deadline',()=>{
  const r=replay([[1000000000,'failure']],{failureThreshold:1,cooldownMs:1000000});
  assert.equal(r.finalState.openUntilMs,1001000000);assert.equal(Number.isSafeInteger(r.finalState.openUntilMs),true);
});
test('all threshold and probe boundaries from1 to10 behave at equality',()=>{
  for(let threshold=1;threshold<=10;threshold++)for(let probes=1;probes<=10;probes++){
    const events=Array.from({length:threshold},(_,i)=>[i,'failure']);
    const deadline=threshold-1+10;
    events.push([deadline-1,'success']);
    for(let i=0;i<probes;i++)events.push([deadline+i,'success']);
    const r=replay(events,{failureThreshold:threshold,probeSuccesses:probes});
    assert.equal(r.rows[threshold-1].after.mode,'open');assert.equal(r.rows[threshold].admission,'blocked');
    assert.equal(r.counts.normal,threshold);assert.equal(r.counts.probe,probes);assert.equal(r.counts.blocked,1);assert.equal(r.counts.openings,1);assert.equal(r.counts.closings,1);assert.deepEqual(r.finalState,closed);
  }
});
test('count conservation and state continuity hold for every prefix of a known trace',()=>{
  const full=replayTrace(example,'standard');
  assert.deepEqual(full.counts,{normal:6,probe:4,blocked:1,successes:5,failures:5,openings:2,closings:1});
  for(let n=1;n<=example.attempts.length;n++){
    const r=replayTrace({...example,attempts:example.attempts.slice(0,n)},'standard');
    assert.deepEqual(r.rows,full.rows.slice(0,n));assert.deepEqual(r.finalState,r.rows.at(-1).after);
    assert.equal(r.counts.normal+r.counts.probe+r.counts.blocked,n);assert.equal(r.counts.successes+r.counts.failures,r.counts.normal+r.counts.probe);
    for(let i=1;i<r.rows.length;i++)assert.deepEqual(r.rows[i].before,r.rows[i-1].after);
  }
});
test('empty, oversized, duplicate, sparse and malformed attempts are rejected',()=>{
  for(const mutate of [x=>{x.attempts=[];},x=>{x.attempts=Array.from({length:257},(_,i)=>({id:`r${i}`,atMs:i,outcome:'success'}));},x=>{x.attempts.push(x.attempts[0]);},x=>{x.attempts=new Array(1);},x=>{x.attempts[0].durationMs=1;},x=>{x.attempts[0].id='a'.repeat(25);},x=>{x.attempts[0].outcome='failure\n';},x=>{x.attempts[0].outcome='timeout';},x=>{x.attempts[1].atMs=0;}]){const x=input([[1,'failure'],[2,'success']]);mutate(x);assert.throws(()=>validateInput(x));}
  for(const atMs of [-1,-0,1.5,Infinity,NaN,1000000001,'1',null,true])assert.throws(()=>validateInput(input([[atMs,'failure']])));
});
test('profile shape, parameters and distinctness are strictly validated',()=>{
  for(const mutate of [x=>{x.profiles=[];},x=>{x.profiles=new Array(1);},x=>{x.profiles.push({...x.profiles[0]});},x=>{x.profiles.push({...x.profiles[0],id:'other',label:'Other'});},x=>{x.profiles[0].id='unknown';},x=>{x.profiles[0].label='Unknown';},x=>{x.profiles[0].reference='';},x=>{x.profiles[0].extra=true;}]){const x=input([[0,'success']]);mutate(x);assert.throws(()=>validateInput(x));}
  for(const key of ['failureThreshold','probeSuccesses','cooldownMs'])for(const value of [0,-0,-1,1.5,Infinity,'2',null,true,key==='cooldownMs'?1000001:11]){
    const x=input([[0,'success']],{[key]:value});assert.throws(()=>validateInput(x));
  }
  const three=input([[0,'success']]);three.profiles=[1,2,3].map(n=>({...profile,id:`p${n}`,label:`P${n}`,failureThreshold:n}));assert.equal(validateInput(three).profiles.length,3);
  three.profiles.push({...profile,id:'p4',label:'P4',failureThreshold:4});assert.throws(()=>validateInput(three));
});
test('metadata rejects unknown fields, malformed Unicode, controls and oversized prompts',()=>{
  for(const mutate of [x=>{x.traceId='bad\n';},x=>{x.title='wrong\u200b';},x=>{x.context='line\nline';},x=>{x.title='\ud800';},x=>{x.initialState='open';}]){const x=input([[0,'success']]);mutate(x);assert.throws(()=>validateInput(x));}
  const x=input([[0,'success']]);x.title='a'.repeat(40);x.context='b'.repeat(80);x.traceId='x'.repeat(40);x.profiles=[1,2,3].map(n=>({...profile,id:`p${n}`,label:String(n).repeat(24),reference:'r'.repeat(40),failureThreshold:n,cooldownMs:1000000}));assert.throws(()=>validateInput(x),/500/);
});
test('Unknown and missing choice withhold the entire replay and arbitrary profile IDs fail',()=>{
  assert.deepEqual(breakerPlan(example,null),{status:'incomplete',analysis:null});assert.deepEqual(breakerPlan(example,'unknown'),{status:'unknown',analysis:null});
  for(const choice of [undefined,'unknown\n','STANDARD','other',0,false,{}]){assert.throws(()=>breakerPlan(example,choice));assert.throws(()=>replayTrace(example,choice));}
});
test('Question carries documented profiles and hashes while individual attempts stay local',()=>{
  const q=requestFor(example,CONFIG,'profile',id(1)),p=previewInput(example,CONFIG);
  assert.ok(q.prompt.includes('Standard: fail=2, wait=10ms, probes=2; Runbook section 2'));assert.ok(q.prompt.includes(hash(example).slice(0,12)));
  assert.equal(q.data.attempts_hash,hash(example.attempts));assert.equal(q.data.profiles_hash,hash(example.profiles));assert.equal(q.data.policy_hash,POLICY_HASH);assert.equal(q.ttl,900);
  assert.equal(q.target_user_id,CONFIG.participant.id);assert.deepEqual(q.options.map(o=>o.value),['standard','cautious','unknown']);
  assert.ok(!JSON.stringify(q).includes('request-1'));assert.ok(!JSON.stringify(q).includes('atMs'));assert.deepEqual(p.source,example);
});
test('validated input and replay rows are detached from caller objects',()=>{
  const source=structuredClone(example),before=structuredClone(source),v=validateInput(source),r=replayTrace(source,'standard');
  assert.deepEqual(source,before);v.attempts[0].outcome='success';r.rows[0].after.failureStreak=999;r.profile.cooldownMs=999;assert.deepEqual(source,before);
  assert.equal(r.sourceHash,hash(source));assert.equal(r.attemptsHash,hash(source.attempts));assert.notEqual(hash({...source,profiles:[{...source.profiles[0],cooldownMs:11}]}),r.sourceHash);
});
