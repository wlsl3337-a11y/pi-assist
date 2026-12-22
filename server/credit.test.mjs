import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createAccountService,identityKey} from './account-core.mjs';
import {createCreditLedger} from './credit-ledger.mjs';
import {createChargedAnalysis} from './credit-ai-route.mjs';
function dbFixture(){
 const records=new Map();let queue=Promise.resolve();
 const snap=(map,id)=>({exists:map.has(id),data:()=>structuredClone(map.get(id))});
 const db={records,collection:name=>({doc:id=>({id:name+'/'+id,get:async()=>snap(records,name+'/'+id)})}),runTransaction(fn){
  const task=queue.then(async()=>{const stage=new Map([...records].map(([k,v])=>[k,structuredClone(v)]));const value=await fn({get:async r=>snap(stage,r.id),set:(r,data)=>stage.set(r.id,structuredClone(data)),create:(r,data)=>{assert(!stage.has(r.id));stage.set(r.id,structuredClone(data));}});records.clear();for(const [k,v]of stage)records.set(k,v);return value;});queue=task.catch(()=>{});return task;
 }};return db;
}
const claims={email_verified:true,firebase:{sign_in_provider:'google.com',identities:{'google.com':['google']}}};
async function fixture(){let time=1000;const db=dbFixture(),service=createAccountService({db,verifyIdToken:async token=>{if(token!=='valid')throw Error();return claims;}});service.ledger=createCreditLedger({db,now:()=>time});await service.session('Bearer valid');return {db,service,key:identityKey(claims),tick:n=>time+=n,balance:()=>service.balance('Bearer valid')};}
test('concurrent requests cannot overspend the single trial; repeats cannot mint credits',async()=>{
 const f=await fixture(),id=randomUUID();const results=await Promise.allSettled([f.service.ledger.reserve(f.key,id,'hash'),f.service.ledger.reserve(f.key,randomUUID(),'hash')]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await f.balance()).freeRemaining,0);
 await assert.rejects(()=>f.service.ledger.reserve(f.key,id,'other'),e=>e.code==='REQUEST_ALREADY_HANDLED');
 await f.service.ledger.settle(results.find(r=>r.status==='fulfilled').value,false);
 await f.service.ledger.settle(results.find(r=>r.status==='fulfilled').value,false);
 assert.equal((await f.balance()).freeRemaining,1);
});
test('crash recovery refunds expired holds; late success cannot charge a refunded trial',async()=>{
 const f=await fixture();const hold=await f.service.ledger.reserve(f.key,randomUUID(),'hash');f.tick(120001);await f.service.ledger.recover(f.key);
 assert.equal((await f.balance()).freeRemaining,1);assert.equal(await f.service.ledger.settle(hold,true),false);assert.equal((await f.balance()).freeRemaining,1);
});
test('free first, paid carry-over and two concurrent hold limit',async()=>{
 const f=await fixture(),ref='aiCreditAccounts/'+f.key;f.db.records.get(ref).paidRemaining=5;
 const a=await f.service.ledger.reserve(f.key,randomUUID(),'hash'),b=await f.service.ledger.reserve(f.key,randomUUID(),'hash');
 await assert.rejects(()=>f.service.ledger.reserve(f.key,randomUUID(),'hash'),e=>e.code==='ANALYSIS_IN_PROGRESS');
 await f.service.ledger.settle(a,true);await f.service.ledger.settle(b,false);
 assert.equal((await f.balance()).freeRemaining,0);assert.equal((await f.balance()).paidRemaining,5);
});
async function httpFixture(provider,timeoutMs=40000){
 const f=await fixture();let calls=0;const app=express();app.use(express.json());
 app.post('/analysis',createChargedAnalysis({getAccounts:()=>f.service,key:'test-only',timeoutMs,request:async(...args)=>{calls++;return provider(...args);}}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const send=(body={},auth='Bearer valid')=>fetch('http://127.0.0.1:'+server.address().port+'/analysis',{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json'},body:JSON.stringify({images:['a'.repeat(100)],prompt:'synthetic test',requestId:randomUUID(),...body})});
 return {...f,send,calls:()=>calls,close:()=>new Promise(r=>server.close(r))};
}
const result=(value,extra={})=>({ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify(value)}],stop_reason:'end_turn',...extra})});
test('HTTP auth, invalid input and exhausted credits never call the paid provider',async()=>{
 const f=await httpFixture(()=>result({canAssess:true}));try{
 assert.equal((await f.send({},'Bearer invalid')).status,401);assert.equal((await f.send({images:[]})).status,400);assert.equal(f.calls(),0);
 assert.equal((await f.send()).status,200);assert.equal((await f.send()).status,402);assert.equal(f.calls(),1);assert.equal((await f.balance()).freeRemaining,0);
 }finally{await f.close();}
});
for(const [name,provider] of [
 ['provider failure',()=>{throw Error('secret response must never be exposed');}],
 ['malformed output',()=>result({})],['truncated output',()=>result({canAssess:true},{stop_reason:'max_tokens'})]
])test(name+' refunds the reserved credit',async()=>{
 const f=await httpFixture(provider);try{const r=await f.send();assert.equal(r.status,503);assert(!(await r.text()).includes('secret'));assert.equal((await f.balance()).freeRemaining,1);}finally{await f.close();}
});
test('unassessable photo returns the caution result without consuming a trial',async()=>{
 const f=await httpFixture(()=>result({canAssess:false,photoQuality:{adequate:false}}));try{assert.equal((await f.send()).status,200);assert.equal((await f.balance()).freeRemaining,1);}finally{await f.close();}
});
test('same request cannot call the provider or charge twice',async()=>{
 const f=await httpFixture(()=>result({canAssess:true}));try{const requestId=randomUUID();assert.equal((await f.send({requestId})).status,200);assert.equal((await f.send({requestId})).status,409);assert.equal(f.calls(),1);}finally{await f.close();}
});

test('provider timeout aborts work and restores the held credit',async()=>{
 const f=await httpFixture((_url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true})),15);
 try {assert.equal((await f.send()).status,503);assert.equal((await f.balance()).freeRemaining,1);}finally{await f.close();}
});

test('review bonus once across concurrent sessions and restarts, no paid changes',async t=>{
 const old=process.env.PL_REVIEW_UID;
 t.after(()=>{if(old===undefined)delete process.env.PL_REVIEW_UID;else process.env.PL_REVIEW_UID=old;});
 delete process.env.PL_REVIEW_UID;
 const db=dbFixture(), make=()=>createAccountService({db,verifyIdToken:async uid=>({...claims,uid,firebase:{...claims.firebase,identities:{'google.com':[uid]}}})});
 const h='Bearer reviewer',svc=make();
 assert.equal((await svc.session(h)).freeRemaining,1);
 process.env.PL_REVIEW_UID='reviewer';
 assert.equal((await svc.session('Bearer other')).freeRemaining,1);
 const all=await Promise.all(Array.from({length:10},()=>svc.session(h)));
 assert(all.every(r=>r.freeRemaining===31&&r.paidRemaining===0));
 const ledger=createCreditLedger({db}),key=await svc.authenticate(h);
 await ledger.settle(await ledger.reserve(key,randomUUID(),'hash'),false);
 assert.equal((await svc.balance(h)).freeRemaining,31);
 for(let i=0;i<31;i++)await ledger.settle(await ledger.reserve(key,randomUUID(),'hash'),true);
 assert.equal((await make().session(h)).freeRemaining,0);
 await assert.rejects(()=>ledger.reserve(key,randomUUID(),'hash'));
});

import {makeGuard,lockUnused} from './refund-guard.mjs';
import {createHash} from 'node:crypto';
import {pushHandler} from './play-push.mjs';
const tok='fixture-token',oid=createHash('sha256').update(tok).digest('hex'),orderId='GPA.1111-2222-3333-44444';
async function protectedHttp(lookup){
 const f=await httpFixture(()=>result({canAssess:true}));
 const account=f.db.records.get('aiCreditAccounts/'+f.key);
 Object.assign(account,{freeRemaining:0,paidRemaining:10,lots:[{id:oid,left:9},{id:'other',left:1}]});
 f.db.records.set('plOrdersV1/'+oid,{key:f.key,orderId,state:'consumed',credits:10});
 f.db.records.set('aiSpendV1/paid',{outstanding:10});
 f.service.ledger=createCreditLedger({db:f.db,guard:makeGuard(f.db,{bearer:async()=>'mock',request:async()=>({ok:true,json:async()=>({orderId,purchaseToken:tok,...await lookup(f)})})})});
 return f;
}
for(const state of ['REFUNDED','PENDING_REFUND','PARTIALLY_REFUNDED','CANCELED','PROCESSED','UNKNOWN','offline','wrong-token']){
 test('paid AI guard '+state,async t=>{
  const f=await protectedHttp(()=>{
   if(state==='offline')throw Error();
   return state==='wrong-token'?{state:'PROCESSED',purchaseToken:'wrong'}:{state};
  });t.after(f.close);
  const r=await f.send();
  const ok=state==='PROCESSED',revoked=['REFUNDED','CANCELED'].includes(state);
  assert.equal(r.ok,ok);assert.equal(f.calls(),ok?1:0);
  assert.equal((await f.balance()).paidRemaining,ok?9:revoked?1:10);
 });
}
test('refund during AI suppresses result and never restores refunded balance',async t=>{
 let n=0;
 const f=await protectedHttp(()=>({state:++n===1?'PROCESSED':'REFUNDED'}));t.after(f.close);
 const r=await f.send();assert.equal(r.status,409);assert.equal(f.calls(),1);
 assert.equal((await f.balance()).paidRemaining,1);
 assert.equal(f.db.records.get('aiSpendV1/paid').outstanding,1);
});
test('operator lock between lookup and transaction wins',async t=>{
 const f=await protectedHttp(async f=>{
  await lockUnused(f.db,oid,orderId);
  return {state:'PROCESSED'};
 });t.after(f.close);
 f.db.records.get('plOrdersV1/'+oid).credits=9;
 assert.equal((await f.send()).status,503);assert.equal(f.calls(),0);
 assert.equal(f.db.records.get('plOrdersV1/'+oid).refundPending,true);
});
test('authenticated refund push only, replay safe',async t=>{
 const f=await protectedHttp(()=>({state:'PROCESSED'}));t.after(f.close);
 const event={packageName:'com.piassist.app',voidedPurchaseNotification:{purchaseToken:tok,productType:2,refundType:1}};
 const handler=pushHandler(()=>f.db,{PL_PUSH_AUDIENCE:'a',PL_PUSH_EMAIL:'e',PL_PUSH_SUBSCRIPTION:'s'},async()=>({getPayload:()=>({email:'e',email_verified:true})}));
 const send=auth=>handler({get:()=>auth,body:{subscription:'s',message:{data:Buffer.from(JSON.stringify(event)).toString('base64')}}},{sendStatus:n=>n});
 assert.equal(await send(''),401);assert.equal((await f.balance()).paidRemaining,10);
 for(let i=0;i<2;i++)assert.equal(await send('Bearer t'),204);
 assert.equal((await f.balance()).paidRemaining,1);
});
test('session refresh reclaims only refunded lot without AI',async t=>{
 const f=await protectedHttp(()=>({state:'REFUNDED'}));t.after(f.close);
 await f.service.ledger.recover(f.key);
 assert.equal((await f.balance()).paidRemaining,1);assert.equal(f.calls(),0);
});
test('billing outage does not prevent free trial',async t=>{
 const f=await protectedHttp(()=>{throw Error()});t.after(f.close);
 f.db.records.get('aiCreditAccounts/'+f.key).freeRemaining=1;
 await f.service.ledger.recover(f.key);
 assert.equal((await f.send()).status,200);assert.equal((await f.balance()).paidRemaining,10);
});
