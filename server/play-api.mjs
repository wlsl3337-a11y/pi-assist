import {GoogleAuth} from 'google-auth-library';
import {accounts} from './account-routes.mjs';
import {sale,verifier,root,revoke,binding} from './play.mjs';
import {AccountError} from './account-core.mjs';
const auth=new GoogleAuth({...(process.env.PL_PLAY_KEY_FILE?{keyFile:process.env.PL_PLAY_KEY_FILE}:{}),scopes:['https://www.googleapis.com/auth/androidpublisher']});
async function accessToken(){
 const token=await auth.getAccessToken();if(!token)throw Error('PLAY_CREDENTIALS');return token;
}
export function attachPlay(app){
 const mode=process.env.PL_PLAY_MODE;
 const enabled=['test','live'].includes(mode);
 let synced=0,running=false;
 async function reconcile(){
  if(!enabled||running)return;
  running=true;
  try{
   const headers={Authorization:'Bearer '+await accessToken()};
   let page;
   do{
    const u=new URL(root+'voidedpurchases');
    if(page)u.searchParams.set('token',page);
    const r=await fetch(u,{headers,signal:AbortSignal.timeout(15000)});
    if(!r.ok)throw Error();
    const data=await r.json();
    for(const v of data.voidedPurchases||[])if(v.purchaseToken)await revoke(accounts().db,v.purchaseToken);
    page=data.tokenPagination?.nextPageToken;
   }while(page);
   synced=Date.now();
  }catch{console.error('[play] void sync failed; check permissions');}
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
