import {AccountError} from './account-core.mjs';
const valid=n=>Number.isSafeInteger(n)&&n>=0;
function stop(){
 throw new AccountError('AI_BUDGET_UNAVAILABLE',503,'현재 AI 분석 예산을 확인할 수 없거나 잔여 예산이 부족합니다. 이용권은 차감되지 않습니다. 수동 사정은 이용할 수 있습니다.');
}
// Integer micro-USD. Explicit opt-in; separate monthly and cumulative limits.
export function budgetConfig(env=process.env){
 if(env.PL_BUDGET_MODE===undefined||env.PL_BUDGET_MODE==='off')return null;
 if(env.PL_BUDGET_MODE!=='on'||(env.AI_MODEL||'claude-sonnet-4-6')!=='claude-sonnet-4-6')stop();
 const limits={};
 for(const kind of ['free','paid']){
  const base='PL_'+kind.toUpperCase();
  const month=Number(env[base+'_MONTH_MICROUSD']), total=Number(env[base+'_TOTAL_MICROUSD']);
  if(!valid(month)||!valid(total))stop();
  limits[kind]={month,total};
 }
 return limits;
}
export function cost(usage){
 const i=usage?.input_tokens,o=usage?.output_tokens;
 if(!valid(i)||!valid(o)||i===0||usage.cache_creation_input_tokens||usage.cache_read_input_tokens)return null;
 const n=3*i+15*o;
 return valid(n)?n:null;
}
const ceiling=100000;
const doc=(db,kind)=>db.collection('aiSpendV1').doc(kind);
export async function reserveCost(db,tx,limits,kind,time){
 if(!limits)return null;
 const period=new Date(time).toISOString().slice(0,7);
 const ref=doc(db,kind), snap=await tx.get(ref);
 const data=snap.exists?snap.data():{total:0,months:{}};
 if(!valid(data.total)||!data.months||data.blocked)stop();
 const used=data.months[period]??0;
 if(!valid(used)||used+ceiling>limits[kind].month||data.total+ceiling>limits[kind].total)stop();
 tx.set(ref,{...data,total:data.total+ceiling,months:{...data.months,[period]:used+ceiling}});
 return {period,amount:ceiling};
}
export async function settleCost(db,tx,op,usage,consumed=false){
 if(!op.budget){
  if(consumed){
   const r=doc(db,'paid'),snap=await tx.get(r);
   if(snap.exists)tx.set(r,{...snap.data(),outstanding:Math.max(0,(snap.data().outstanding||0)-1)});
  }
  return;
 }
 const {period,amount}=op.budget;
 const ref=doc(db,op.kind),snap=await tx.get(ref);
 const data=snap.data(),used=data?.months?.[period];
 if(!snap.exists||!valid(used)||!valid(data.total)||used<amount||data.total<amount)stop();
 const actual=cost(usage);
 const delta=(actual??amount)-amount;
 tx.set(ref,{...data,total:data.total+delta,months:{...data.months,[period]:used+delta},
  outstanding:Math.max(0,(data.outstanding||0)-(consumed?1:0)),blocked:!!data.blocked||delta>0});
}
