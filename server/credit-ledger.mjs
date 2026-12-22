import {requireOrder} from './refund-guard.mjs';
import {reserveCost,settleCost} from './ai-budget.mjs';
import {createHash} from 'node:crypto';
import {AccountError,checkedBalance} from './account-core.mjs';
const LEASE_MS=120000;
const fail=(code,status,message)=>{throw new AccountError(code,status,message);};
function restorePaid(data,h){
 if(h.revoked)return;
 data.paidRemaining++;
 if(h.lot){
  const lot=data.lots?.find(l=>l.id===h.lot);
  if(lot)lot.left++;
  else data.lots=[{id:h.lot,left:1},...(data.lots||[])];
 }
}
function releaseExpired(data,now){
 checkedBalance(data);
 const holds={...(data.creditHolds||{})};let free=data.freeRemaining,paid=data.paidRemaining;
 for(const [id,h] of Object.entries(holds)){
  if(!h||!['free','paid'].includes(h.kind)||!Number.isSafeInteger(h.expiresAt))fail('BALANCE_UNAVAILABLE',503,'이용 횟수를 확인할 수 없습니다.');
  if(h.expiresAt<=now){if(h.kind==='free')free++;else {restorePaid(data,h);paid=data.paidRemaining;}delete holds[id];}
 }
 const updated={...data,freeRemaining:free,paidRemaining:paid,creditHolds:holds};checkedBalance(updated);return updated;
}
export function createCreditLedger({db,now=Date.now,budget=null,guard=null}){
 const account=key=>db.collection('aiCreditAccounts').doc(key);
 const operation=(key,id)=>db.collection('aiCreditRequests').doc(createHash('sha256').update(key+':'+id).digest('hex'));
 return {
  async recover(key){
   const ids=await db.runTransaction(async tx=>{
    const ref=account(key),s=await tx.get(ref);
    if(!s.exists||s.data().deletionState==='complete')return [];
    const data=releaseExpired(s.data(),now());
    tx.set(ref,data);
    return (data.lots||[]).filter(l=>l.left>0).map(l=>l.id);
   });
   // Best-effort display refresh only. Never reuse this check for authorization.
   if(guard&&ids.length){
    const recent=[...new Set([ids[0],...ids.slice(-2)])];
    await Promise.allSettled(recent.map(id=>guard(key,id)));
   }
  },
  async reserve(key,id,fingerprint,usePaid=false){
   if(!/^[a-f0-9-]{36}$/.test(id||''))fail('REQUEST_ID_REQUIRED',400,'앱을 업데이트한 뒤 다시 시도해주세요.');
   let verified,verifiedAt;
   if(guard){
    const snap=await account(key).get();
    if(snap.exists){
     const a=releaseExpired(snap.data(),now());
     if((usePaid||!a.freeRemaining)&&a.paidRemaining){
      verified=a.lots?.find(l=>l.left>0)?.id;
      await guard(key,verified);
      verifiedAt=now();
     }
    }
   }
   return db.runTransaction(async tx=>{
    const ar=account(key),op=operation(key,id),a=await tx.get(ar),o=await tx.get(op);
    if(!a.exists)fail('SESSION_REQUIRED',409,'Google 로그인 연결을 먼저 확인해주세요.');
    if(o.exists)fail('REQUEST_ALREADY_HANDLED',409,'이미 처리한 분석 요청입니다. 횟수를 새로고침한 뒤 다시 시도해주세요.');
    const data=releaseExpired(a.data(),now()),holds=data.creditHolds;
    if(Object.keys(holds).length>=2)fail('ANALYSIS_IN_PROGRESS',409,'진행 중인 분석이 있습니다. 잠시 기다려주세요.');
    const kind=usePaid?(data.paidRemaining>0?'paid':null):data.freeRemaining>0?'free':data.paidRemaining>0?'paid':null;
    if(!kind)fail('NO_CREDITS',402,'남은 AI 분석 횟수가 없습니다. 수동 사정과 기록 저장은 계속 이용할 수 있어요.');
    if(guard&&kind==='paid'){
     if(!verified||now()-verifiedAt>5000||verified!==data.lots?.find(l=>l.left>0)?.id)
      fail('CREDIT_CHANGED',409,'잔액이 변경되었습니다. 다시 시도해주세요.');
     requireOrder((await tx.get(db.collection('plOrdersV1').doc(verified))).data(),key);
    }
    const limits=typeof budget==='function'?budget():budget;
    let reservation;
    try{reservation=await reserveCost(db,tx,limits,kind,now());}
    catch(err){
     if(kind==='free'&&data.paidRemaining>0&&err.code==='AI_BUDGET_UNAVAILABLE')
       fail('ASK_PAID',409,'무료 체험 예산이 부족합니다. 유료 이용권 1회를 사용하시겠어요?');
     throw err;
    }
    let lot=null;
    if(kind==='free')data.freeRemaining--;
    else {
     data.paidRemaining--;
     const first=data.lots?.find(l=>l.left>0);
     if(first){lot=first.id;first.left--;data.lots=data.lots.filter(l=>l.left>0);}
    }
    holds[id]={kind,lot,expiresAt:now()+LEASE_MS};
    tx.set(ar,data);tx.create(op,{schemaVersion:1,accountKey:key,status:'pending',budget:reservation,kind,fingerprint,createdAtMs:now()});
    return {key,id,lot};
   });
  },
  async verifyResult({key,lot}){
   if(guard&&lot)await guard(key,lot);
  },
  async settle({key,id},success,usage){
   return db.runTransaction(async tx=>{
    const ar=account(key),op=operation(key,id),a=await tx.get(ar),o=await tx.get(op);
    if(!a.exists||!o.exists)fail('BALANCE_UNAVAILABLE',503,'분석 횟수 처리를 확인할 수 없습니다.');
    const previous=o.data();if(previous.status!=='pending')return previous.status==='succeeded';
    const data=releaseExpired(a.data(),now()),hold=data.creditHolds[id];
    const consumed=!!(hold?.lot&&!hold.revoked&&success);
    if(hold?.revoked)success=false;
    await settleCost(db,tx,previous,usage,consumed);
    if(!hold){tx.set(ar,data);tx.set(op,{...previous,status:'expired'});return false;}
    delete data.creditHolds[id];
    if(!success){if(hold.kind==='free')data.freeRemaining++;else restorePaid(data,hold);}
    checkedBalance(data);tx.set(ar,data);tx.set(op,{...previous,status:success?'succeeded':'failed',finishedAtMs:now()});return success;
   });
  }
 };
}
