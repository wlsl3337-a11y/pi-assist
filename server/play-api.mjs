import {GoogleAuth} from 'google-auth-library';
import {accounts} from './account-routes.mjs';
import {sale,verifier,root,revoke,binding} from './play.mjs';
import {AccountError} from './account-core.mjs';
const auth=new GoogleAuth({...(process.env.PL_PLAY_KEY_FILE?{keyFile:process.env.PL_PLAY_KEY_FILE}:{}),scopes:['https://www.googleapis.com/auth/androidpublisher']});
const expected='pressure-lens-billing@pressure-lens.iam.gserviceaccount.com';
async function failureCode(response){
 const data=await response.json().catch(()=>null);
 const e=data?.error;
 const codes=[e?.errors?.[0]?.reason,e?.details?.[0]?.reason,e?.status];
 const allowed=['permissionDenied','insufficientPermissions','authError','invalidCredentials','accessNotConfigured','forbidden','unauthorized','ACCESS_TOKEN_SCOPE_INSUFFICIENT','SERVICE_DISABLED','ACCESS_TOKEN_EXPIRED','PERMISSION_DENIED','UNAUTHENTICATED','INVALID_ARGUMENT','notFound','rateLimitExceeded'];
 const message=String(e?.message||'');
 const category=/insufficient permissions|does not have permission/i.test(message)?'permission':
   /invalid authentication credentials|invalid credentials|invalid token/i.test(message)?'credentials':
   /not been used|disabled/i.test(message)?'api-disabled':'unclassified';
 return [category,...codes.filter(x=>allowed.includes(x))].join('/');
}
async function accessToken(){
 if(process.env.PL_PLAY_KEY_FILE){
  const client=await auth.getClient();
  if(client.email!==expected)throw Error('BILLING_ACCOUNT_MISMATCH');
 }
 const token=await auth.getAccessToken();if(!token)throw Error('PLAY_CREDENTIALS');return token;
}
export function attachPlay(app){
 const mode=process.env.PL_PLAY_MODE;
 const enabled=['test','live'].includes(mode);
 let synced=0,running=false;
 async function reconcile(){
  if(!enabled||running)return;
  running=true;
  let stage='token',status=0;
  const source=process.env.PL_PLAY_KEY_FILE?'billing-file':'default';
  try{
   const headers={Authorization:'Bearer '+await accessToken()};
   stage='request';
   let page;
   do{
    const u=new URL(root+'voidedpurchases');
    if(page)u.searchParams.set('token',page);
    const r=await fetch(u,{headers,signal:AbortSignal.timeout(15000)});
    status=r.status;
    if(!r.ok){
     console.error('[play] sync failed',source,'request',status,await failureCode(r));
     return;
    }
    stage='parse';
    const data=await r.json();
    stage='sync';
    for(const v of data.voidedPurchases||[])if(v.purchaseToken)await revoke(accounts().db,v.purchaseToken);
    stage='request';page=data.tokenPagination?.nextPageToken;
   }while(page);
   synced=Date.now();
     console.info('[play] sync OK',source);
  }catch(e){
   const reason=e?.message==='BILLING_ACCOUNT_MISMATCH'?'wrong-account':['ENOENT','EACCES','ENOTFOUND','ECONNRESET'].includes(e?.code)?e.code:
    e instanceof SyntaxError?'invalid-json':e?.name==='TimeoutError'?'timeout':
    e?.response?.data?.error==='invalid_grant'?'invalid-grant':'unknown';
   console.error('[play] sync failed',source,stage,status,reason);
  }
  finally{running=false;}
 }
 if(enabled){void reconcile();setInterval(reconcile,900000).unref();}
 app.post('/api/play/:action',async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!enabled)return res.status(503).json({code:'PLAY_DISABLED'});
  try{
   const {db,authenticate}=accounts(),authorization=req.get('authorization');
   const {sku,token}=req.body||{};
   if(req.params.action==='verify'){
    return res.json(await verifier({db,authenticate,accessToken,mode})({authorization,sku,token}));
   }
   if(!['catalog','start'].includes(req.params.action)||Date.now()-synced>3600000)return res.status(503).json({code:'PLAY_OFFLINE'});
   const key=await authenticate(authorization);
   if(mode==='test'&&req.params.action==='catalog'&&!(process.env.PL_TEST_BINDINGS||'').split(',').includes(binding(key)))return res.json({allowed:[],tester:binding(key)});
   if(req.params.action==='start'&&!sku)return res.sendStatus(400);
   return res.json(await sale(db,key,req.params.action==='start'?sku:null));
  }catch(e){return res.status(e instanceof AccountError?e.status:503).json({code:e instanceof AccountError?e.code:'CHECK_ORDER'});}
 });
}
