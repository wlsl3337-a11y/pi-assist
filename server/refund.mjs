import {lockUnused} from "./refund-guard.mjs";
// Operator-only tool. No public route. Preview unless an exact confirmation is entered.
import {createInterface} from 'node:readline/promises';
import {GoogleAuth} from 'google-auth-library';
import {revokeOrder} from './play.mjs';
import {initializeApp,applicationDefault} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
const db=getFirestore(initializeApp({projectId:'pressure-lens',credential:applicationDefault()},'refund-review'));
const cli=createInterface({input:process.stdin,output:process.stdout});
async function review(){
 const id=(await cli.question('Google Play order ID: ')).trim();
 if(!/^GPA\.[0-9-]{10,40}$/.test(id))throw Error();
 const results=await db.collection('plOrdersV1').where('orderId','==',id).limit(2).get();
 if(results.size!==1)throw Error();
 const doc=results.docs[0],o=doc.data();
 if(o.state==='void')return console.log('Already reversed.');
 const a=(await db.collection('aiCreditAccounts').doc(o.key).get()).data();
 const left=a?.lots?.find(x=>x.id===doc.id)?.left||0;
 console.log({sku:o.sku,test:o.test,granted:o.credits,remaining:left});
 if(process.argv[2]!=='--full-refund')return console.log('Preview only.');
 if(o.state!=='consumed'||left!==o.credits)throw Error();
 const answer=await cli.question('Full refund and revoke. Check Play order total first. Type REFUND '+id+' to proceed: ');
 if(answer!=='REFUND '+id)return;
 const auth=new GoogleAuth({...(process.env.PL_PLAY_KEY_FILE?{keyFile:process.env.PL_PLAY_KEY_FILE}:{}),scopes:['https://www.googleapis.com/auth/androidpublisher']});
 const bearer=await auth.getAccessToken();
 await lockUnused(db,doc.id,id);
 const r=await fetch('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.piassist.app/orders/'+encodeURIComponent(id)+':refund?revoke=true',
 {method:'POST',headers:{Authorization:'Bearer '+bearer},signal:AbortSignal.timeout(20000),redirect:'error'});
 if(!r.ok)throw Error();
 await revokeOrder(db,doc.id);console.log('Reversed. Verify settlement in Play Console.');
}
try{await review()}catch{console.error('Stopped. Verify order and ledger manually before retrying.');process.exitCode=1}
finally{cli.close();await db.terminate()}
