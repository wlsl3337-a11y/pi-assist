import {createHash} from 'node:crypto';
import {AccountError} from './account-core.mjs';
import {revokeOrder} from './play.mjs';
import {accessToken} from './play-auth.mjs';

const orders='https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.piassist.app/orders/';
function unavailable(){
 throw new AccountError('PLAY_CHECK_REQUIRED',503,'구매 상태를 확인할 수 없거나 환불 처리 중입니다. 잠시 후 다시 시도해주세요.');
}
export function requireOrder(o,key){
 if(!o||o.key!==key||o.state!=='consumed'||o.refundPending||!/^GPA\.[0-9-]{10,40}$/.test(o.orderId))unavailable();
}
export function makeGuard(db,{request=fetch,bearer=accessToken}={}){
 return async (key,id)=>{
  if(!/^[a-f0-9]{64}$/.test(id||''))unavailable();
  const ref=db.collection('plOrdersV1').doc(id);
  const o=(await ref.get()).data();
  requireOrder(o,key);
  let result;
  try{
   const response=await request(orders+encodeURIComponent(o.orderId),{
    headers:{Authorization:'Bearer '+await bearer()},signal:AbortSignal.timeout(6000),redirect:'error',cache:'no-store'
   });
   if(!response.ok){console.warn('[play] order lookup HTTP',response.status);unavailable();}
   result=await response.json();
  }catch{unavailable();}
  if(result?.orderId!==o.orderId||typeof result.purchaseToken!=='string'||
     createHash('sha256').update(result.purchaseToken).digest('hex')!==id)unavailable();
  if(['REFUNDED','CANCELED'].includes(result.state)){
   await revokeOrder(db,id);
   throw new AccountError('ORDER_REVOKED',409,'환불 또는 취소된 주문입니다. 이용권 잔액을 새로고침해주세요.');
  }
  if(result.state!=='PROCESSED')unavailable();
 };
}
export async function lockUnused(db,id,orderId){
 await db.runTransaction(async tx=>{
  const ref=db.collection('plOrdersV1').doc(id),o=(await tx.get(ref)).data();
  if(!o?.key||o.orderId!==orderId)unavailable();
  requireOrder(o,o.key);
  const a=(await tx.get(db.collection('aiCreditAccounts').doc(o.key))).data();
  if(!a||a.deletionState||a.lots?.find(l=>l.id===id)?.left!==o.credits||
    Object.values(a.creditHolds||{}).some(h=>h.lot===id))unavailable();
  tx.set(ref,{...o,refundPending:true,refundStarted:Date.now()});
 });
}
