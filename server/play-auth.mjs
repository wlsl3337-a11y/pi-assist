import {GoogleAuth} from 'google-auth-library';
const auth=new GoogleAuth({...(process.env.PL_PLAY_KEY_FILE?{keyFile:process.env.PL_PLAY_KEY_FILE}:{}),scopes:['https://www.googleapis.com/auth/androidpublisher']});
const expected='pressure-lens-billing@pressure-lens.iam.gserviceaccount.com';
export async function accessToken(){
 if(process.env.PL_PLAY_KEY_FILE){
  const client=await auth.getClient();
  if(client.email!==expected)throw Error('BILLING_ACCOUNT_MISMATCH');
 }
 const token=await auth.getAccessToken();if(!token)throw Error('PLAY_CREDENTIALS');return token;
}
