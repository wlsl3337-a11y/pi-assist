import {createHash} from 'node:crypto';
import {checkedBalance,AccountError} from './account-core.mjs';
import {budgetConfig} from './ai-budget.mjs';
export const packs=new Map([['pl_1',1],['pl_5',5],['pl_10',10]]);
export const root='https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.piassist.app/purchases/';
const hash=x=>createHash('sha256').update(x).digest('hex');
export const binding=key=>hash('pl-billing-v1:'+key);
const order=(db,id)=>db.collection('plOrdersV1').doc(id);
const balance=(db,key)=>db.collection('aiCreditAccounts').doc(key);
const pool=db=>db.collection('aiSpendV1').doc('paid');
const stop=()=>{throw new AccountError('SALES_CLOSED',409,'지금은 구매할 수 없습니다. 잠시 후 다시 시도해주세요.')};
// Reserve a short-lived slot before opening Play. Never discard a verified order
// just because the user completed payment after the slot expired.
export async function sale(db,key,sku,now=Date.now(),env=process.env){
 const limits=budgetConfig(env);
 if(env.PL_PLAY_MODE==="test"&&!(env.PL_TEST_BINDINGS||"").split(",").includes(binding(key)))stop();
 if(!limits||!['test','live'].includes(env.PL_PLAY_MODE)||env.PL_SALES_OPEN!=='yes')stop();
 return db.runTransaction(async tx=>{
  const ref=pool(db),s=await tx.get(ref),b=s.exists?s.data():{total:0,months:{}};
  const user=await tx.get(balance(db,key));checkedBalance(user.data());
  const slots=Object.fromEntries(Object.entries(b.slots||{}).filter(([,v])=>v.until>now));
  const id=binding(key);
  if(sku&&slots[id])stop();
  const pending=Object.values(slots).reduce((n,v)=>n+v.count,0);
  const used=b.months[new Date(now).toISOString().slice(0,7)]||0;
  const funds=Math.min(limits.paid.total-b.total,limits.paid.month-used);
  const available=b.blocked||slots[id]?0:Math.floor(funds/100000)-(b.outstanding||0)-pending;
  const allowed=[...packs].filter(([,n])=>n<=available).map(([k])=>k);
  if(sku){
   if(!allowed.includes(sku))stop();
   slots[id]={sku,count:packs.get(sku),until:now+300000};
   tx.set(ref,{...b,slots});
  }
  return {allowed,binding:id,mode:env.PL_PLAY_MODE};
 });
}
export function verifier({db,authenticate,accessToken,request=fetch,mode='test'}){
 return async ({authorization,sku,token})=>{
  const key=await authenticate(authorization);
  if(!['test','live'].includes(mode)||!packs.has(sku)||typeof token!=='string'||!token||token.length>4096)throw Error('INVALID');
  const url=root+'products/'+sku+'/tokens/'+encodeURIComponent(token);
  const headers={Authorization:'Bearer '+await accessToken()};
  const response=await request(url,{headers,redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error('VERIFY_FAILED');
  const p=await response.json();
  const test=p.purchaseType===0;
  if((mode==='test'?!test:p.purchaseType!==undefined)||p.purchaseState!==0||
     p.obfuscatedExternalAccountId!==binding(key)||(p.productId!==undefined&&p.productId!==sku)||
     (p.quantity??1)!==1||![0,1].includes(p.consumptionState))throw Error('NOT_VERIFIED');
  const id=hash(token),ref=order(db,id),ar=balance(db,key),pr=pool(db);
  await db.runTransaction(async tx=>{
   const prev=await tx.get(ref);
   if(prev.exists){
    if(prev.data().key!==key||prev.data().sku!==sku||prev.data().state==='void')throw Error('CONFLICT');
    return;
   }
   if(p.consumptionState!==0)throw Error('ALREADY_CONSUMED');
   const a=await tx.get(ar),ps=await tx.get(pr),record=a.data();checkedBalance(record);
   const b=ps.exists?ps.data():{total:0,months:{}};
   const n=packs.get(sku);
   record.paidRemaining+=n;checkedBalance(record);
   record.lots=[...(record.lots||[]),{id,left:n}];
   if(b.slots?.[binding(key)]?.sku===sku)delete b.slots[binding(key)];
   b.outstanding=(b.outstanding||0)+n;
   tx.set(pr,b);tx.set(ar,record);
   tx.create(ref,{key,sku,credits:n,state:'granted',test,at:Date.now(),orderId:p.orderId??null});
  });
  if(p.consumptionState===0){
   const r=await request(url+':consume',{method:'POST',headers,redirect:'error',signal:AbortSignal.timeout(10000)});
   if(!r.ok)throw Error('RETRY_CONSUME_SAME_TOKEN');
  }
  await db.runTransaction(async tx=>{
   const s=await tx.get(ref);
   if(s.data()?.state==='granted')tx.set(ref,{...s.data(),state:'consumed'});
  });
  return {consumed:true};
 };
}
// Called only by the authenticated Google polling job, never by a client.
export async function revoke(db,token){return revokeOrder(db,hash(token));}
export async function revokeOrder(db,id){
 const ref=order(db,id);
 return db.runTransaction(async tx=>{
  const s=await tx.get(ref),o=s.data();
  if(!s.exists){tx.set(ref,{state:'void',at:Date.now()});return;}
  if(o.state==='void')return;
  const ar=balance(db,o.key),a=(await tx.get(ar)).data(),pr=pool(db),ps=await tx.get(pr);
  let removed=0;
  if(a&&!a.deletionState){
   checkedBalance(a);
   const lot=a.lots?.find(l=>l.id===id);
   removed=lot?.left||0;
   a.lots=(a.lots||[]).filter(l=>l.id!==id);
   a.paidRemaining-=removed;
   for(const h of Object.values(a.creditHolds||{})){
    if(h.lot===id&&!h.revoked){h.revoked=true;removed++;}
   }
   checkedBalance(a);tx.set(ar,a);
  }
  if(ps.exists)tx.set(pr,{...ps.data(),outstanding:Math.max(0,(ps.data().outstanding||0)-removed)});
  tx.set(ref,{...o,state:'void',removed,voidAt:Date.now()});
 });
}
