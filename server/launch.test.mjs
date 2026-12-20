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
import {verifier as sandbox,binding} from './play.mjs';
import {budgetConfig,cost} from './ai-budget.mjs';
const usage={input_tokens:5652,output_tokens:588};
const limits={free:{month:100000,total:200000},paid:{month:100000,total:200000}};
async function setup(){
 const f=await fixture();
 const ledger=createCreditLedger({db:f.db,budget:limits,now:()=>Date.UTC(2026,11,14)});
 const a=()=>f.db.records.get('aiCreditAccounts/'+f.key);
 const spend=(k='free')=>f.db.records.get('aiSpendV1/'+k)?.total;
 const reserve=()=>ledger.reserve(f.key,randomUUID(),'x');
 return {...f,a,ledger,spend,reserve};
}
test('monthly and absolute budgets must be configured',()=>{
 assert.throws(()=>budgetConfig({PL_BUDGET_MODE:'on'}));
 assert.equal(cost(usage),25776);
});
test('failed analysis restores trial but records cost once',async()=>{
 const f=await setup(),h=await f.reserve();
 await f.ledger.settle(h,false,usage);await f.ledger.settle(h,false,usage);
 assert.equal(f.a().freeRemaining,1);assert.equal(f.spend(),25776);
 await assert.rejects(f.reserve,{code:'AI_BUDGET_UNAVAILABLE'});
 assert.equal(f.a().freeRemaining,1);
});
test('concurrent paid reservations cannot exceed budget',async()=>{
 const f=await setup();Object.assign(f.a(),{paidRemaining:3,freeRemaining:0});
 const r=await Promise.allSettled([f.reserve(),f.reserve()]);
 assert.equal(r.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(f.a().paidRemaining,2);assert.equal(f.spend('paid'),100000);
});
test('unknown provider cost keeps full reservation, separate pools',async()=>{
 const f=await setup();f.a().paidRemaining=1;
 const h=await f.reserve();await f.ledger.settle(h,true);
 assert.equal(f.spend(),100000);await f.reserve();assert.equal(f.spend('paid'),100000);
});
test('overrun freezes pool',async()=>{
 const f=await setup();const h=await f.reserve();
 await f.ledger.settle(h,false,{input_tokens:40000,output_tokens:1});
 assert.equal(f.db.records.get('aiSpendV1/free').blocked,true);
});
async function play(overrides={},fail=false){
 const f=await setup();let called=0;
 const verify=sandbox({db:f.db,authenticate:async()=>f.key,accessToken:async()=>'test',
 request:async(url)=>url.endsWith(':consume')?{ok:++called>Number(fail)}:{ok:true,json:async()=>({
 purchaseType:0,purchaseState:0,consumptionState:0,obfuscatedExternalAccountId:binding(f.key),...overrides})}});
 return {...f,buy:()=>verify({sku:'pl_5',token:'test-token'})};
}
for(const [name,obj] of Object.entries({pending:{purchaseState:2},cancelled:{purchaseState:1},live:{purchaseType:undefined},wrongAccount:{obfuscatedExternalAccountId:'x'},wrongSku:{productId:'pl_10'},consumed:{consumptionState:1}})){
 test('refuse '+name,async()=>{const f=await play(obj);await assert.rejects(f.buy);assert.equal(f.a().paidRemaining,0)});
}
test('replay after consume failure grants once',async()=>{
 const f=await play({},true);await assert.rejects(f.buy,/RETRY_CONSUME/);await f.buy();
 assert.equal(f.a().paidRemaining,5);
});
async function httpFixture(provider,timeoutMs=40000){
 const f=await fixture();let calls=0;const app=express();app.use(express.json());
 app.post('/analysis',createChargedAnalysis({getAccounts:()=>f.service,key:'test-only',timeoutMs,request:async(...args)=>{calls++;return provider(...args);}}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const send=(body={},auth='Bearer valid')=>fetch('http://127.0.0.1:'+server.address().port+'/analysis',{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json'},body:JSON.stringify({images:['a'.repeat(100)],prompt:'synthetic test',requestId:randomUUID(),...body})});
 return {...f,send,calls:()=>calls,close:()=>new Promise(r=>server.close(r))};
}
const result=(value,extra={})=>({ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify(value)}],stop_reason:'end_turn',...extra})});
for(const data of [{canAssess:true,photoQuality:{adequate:false}},{canAssess:true,photoQuality:{status:'FAIL'}},{wounds:[]}]){
 test('no charge for '+JSON.stringify(data),async()=>{
 const f=await httpFixture(()=>result(data));try{assert.equal((await f.send()).status,200);assert.equal((await f.balance()).freeRemaining,1)}finally{await f.close()}
 });
}
import {sale,revoke} from './play.mjs';
test('paid use and chargeback only remove remaining units, even on replay',async()=>{
 const f=await play();await f.buy();f.a().freeRemaining=0;
 const h=await f.service.ledger.reserve(f.key,randomUUID(),'fp');
 await f.service.ledger.settle(h,true);
 assert.equal(f.spend('paid'),0);
 const b=()=>f.db.records.get('aiSpendV1/paid');
 assert.equal(b().outstanding,4);
 await revoke(f.db,'test-token');await revoke(f.db,'test-token');
 assert.equal(f.a().paidRemaining,0);assert.equal(b().outstanding,0);await assert.rejects(f.buy);
});
test('reversal during analysis cannot revive a revoked credit',async()=>{
 const f=await play();await f.buy();f.a().freeRemaining=0;
 const h=await f.service.ledger.reserve(f.key,randomUUID(),'fp');
 await revoke(f.db,'test-token');assert.equal(await f.service.ledger.settle(h,true),false);
 assert.equal(f.a().paidRemaining,0);
});
test('separate later order survives earlier cancellation',async()=>{
 const f=await play();await f.buy();
 const buy=sandbox({db:f.db,authenticate:async()=>f.key,accessToken:async()=>'test',
 request:async()=>({ok:true,json:async()=>({purchaseState:0,consumptionState:0,obfuscatedExternalAccountId:binding(f.key)})}),mode:'live'});
 await buy({sku:'pl_1',token:'second'});await revoke(f.db,'test-token');assert.equal(f.a().paidRemaining,1);
});
test('sale capacity includes pending and granted credits',async()=>{
 const f=await play();
 const e={PL_BUDGET_MODE:'on',PL_PLAY_MODE:'test',PL_SALES_OPEN:'yes',PL_TEST_BINDINGS:binding(f.key),PL_FREE_MONTH_MICROUSD:'1',PL_FREE_TOTAL_MICROUSD:'1',PL_PAID_MONTH_MICROUSD:'500000',PL_PAID_TOTAL_MICROUSD:'500000'};
 const catalog=()=>sale(f.db,f.key,null,1000,e);
 assert.deepEqual((await catalog()).allowed,['pl_1','pl_5']);
 await sale(f.db,f.key,'pl_5',1000,e);assert.deepEqual((await catalog()).allowed,[]);
 await f.buy();assert.deepEqual((await catalog()).allowed,[]);
 await revoke(f.db,'test-token');assert.deepEqual((await catalog()).allowed,['pl_1','pl_5']);
});
test('sales off by default and unknown tester blocked',async()=>{
 const f=await setup();await assert.rejects(sale(f.db,f.key,'pl_1',1,{}));
 await assert.rejects(sale(f.db,f.key,'pl_1',1,{PL_PLAY_MODE:'test'}));
});
test('expired paid reservation returns to original order and is revoked once',async()=>{
 const f=await play();await f.buy();f.a().freeRemaining=0;
 await f.service.ledger.reserve(f.key,randomUUID(),'fp');f.tick(120001);
 await f.service.ledger.recover(f.key);assert.equal(f.a().paidRemaining,5);
 await revoke(f.db,'test-token');assert.equal(f.a().paidRemaining,0);
});
test('paid alternative requires consent and preserves unused free credit',async()=>{
 const f=await play();await f.buy();
 const ledger=createCreditLedger({db:f.db,budget:{...limits,free:{month:0,total:0}}});
 const id=randomUUID();
 await assert.rejects(ledger.reserve(f.key,id,'fp'),{code:'ASK_PAID'});
 assert.equal(f.a().paidRemaining,5);
 const h=await ledger.reserve(f.key,id,'fp',true);await ledger.settle(h,true,usage);
 assert.equal(f.a().freeRemaining,1);assert.equal(f.a().paidRemaining,4);
 assert.equal(f.spend('paid'),25776);
});
