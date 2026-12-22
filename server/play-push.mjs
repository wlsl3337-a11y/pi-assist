import {OAuth2Client} from 'google-auth-library';
import {revoke} from './play.mjs';
const client=new OAuth2Client();
export function pushHandler(getDB,env=process.env,verify=opts=>client.verifyIdToken(opts)){
 return async (req,res)=>{
  const audience=env.PL_PUSH_AUDIENCE,email=env.PL_PUSH_EMAIL,subscription=env.PL_PUSH_SUBSCRIPTION;
  if(!audience||!email||!subscription)return res.sendStatus(404);
  const match=/^Bearer (\S+)$/.exec(req.get('authorization')||'');
  if(!match)return res.sendStatus(401);
  try{
   const ticket=await verify({idToken:match[1],audience});
   const user=ticket.getPayload();
   if(user?.email!==email||user.email_verified!==true||req.body?.subscription!==subscription)
    return res.sendStatus(403);
  }catch{return res.sendStatus(401);}
  let event;
  try{
   const encoded=req.body.message.data;
   if(typeof encoded!=='string'||encoded.length>65536)throw Error();
   event=JSON.parse(Buffer.from(encoded,'base64').toString('utf8'));
  }catch{return res.sendStatus(400);}
  const v=event?.voidedPurchaseNotification;
  if(event?.packageName!=='com.piassist.app'||v?.productType!==2||v.refundType!==1)
   return res.sendStatus(204);
  if(typeof v.purchaseToken!=='string'||!v.purchaseToken||v.purchaseToken.length>4096)return res.sendStatus(400);
  try{await revoke(getDB(),v.purchaseToken);return res.sendStatus(204);}
  catch{return res.sendStatus(503);}
 };
}
