import { createRequire } from 'node:module';
import { S3Backend } from '@backloghq/opslog-s3';
const require=createRequire(import.meta.url);
// Use the exact SDK in the pinned backend's closure, not a separately floating dependency.
export const sdk=require(createRequire(require.resolve('@backloghq/opslog-s3')).resolve('@aws-sdk/client-s3'));
export function configured(prefix, report = ()=>{}) {
  if (!/^agentic\/build-cache\/v1\/qualifications\/task-0wr\.15\.13\/[0-9a-f-]{36}(\/|$)/.test(prefix)) throw Error('unsafe-prefix');
  const needed=['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_DEFAULT_REGION','AWS_ENDPOINT_URL_S3','S3_CACHE_BUCKET','S3_CACHE_PATH_STYLE'];
  if(needed.some(k=>!process.env[k])) throw Error('missing-live-configuration');
  const bucket=process.env.S3_CACHE_BUCKET;
  const client=new sdk.S3Client({region:process.env.AWS_DEFAULT_REGION,endpoint:process.env.AWS_ENDPOINT_URL_S3,
    forcePathStyle:['true','1'].includes(process.env.S3_CACHE_PATH_STYLE),maxAttempts:1,
    credentials:{accessKeyId:process.env.AWS_ACCESS_KEY_ID,secretAccessKey:process.env.AWS_SECRET_ACCESS_KEY},
    requestHandler:{requestTimeout:15000,connectionTimeout:5000}});
  let calls=0;
  client.middlewareStack.add((next,context)=>async args=>{
    const input=args.input;
    if(input.Bucket!==bucket || (input.Key && !input.Key.startsWith(prefix+'/')) ||
       (input.Prefix && !input.Prefix.startsWith(prefix+'/'))) throw Error('scope-rejected');
    if(++calls>1200) throw Error('request-budget');
    const event={command:context.commandName,key:input.Key,uploadBytes:typeof input.Body==='string'?Buffer.byteLength(input.Body):input.Body?.byteLength??0};
    report({...event,phase:'attempt'});
    const result=await next(args);
    report({...event,phase:'response',downloadBytes:context.commandName==='GetObjectCommand'?Number(result.output.ContentLength??0):0,status:result.output.$metadata?.httpStatusCode});
    return result;
  },{step:'initialize',name:'qualificationScope'});
  client.middlewareStack.add((next,context)=>async args=>{
    report({command:context.commandName,phase:'request',uploadBytes:0});
    return next(args);
  },{step:'finalizeRequest',name:'qualificationRequests',priority:'low'});
  return {client,bucket,backend:new S3Backend({bucket,prefix,client})};
}
