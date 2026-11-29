// Owner-only API adapter. The UI must explicitly confirm completion/deletion.
export function walltalkApi(request) {
 const rpc=async(name,args={})=>{
   const res=await request('/rest/v1/rpc/'+name,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)});
   return res.json();
 };
 async function complete(ids) {
   if(!Array.isArray(ids)||ids.length<1||ids.length>100||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!/^[0-9a-f]{64}$/.test(id)))throw Error('対象記録を確認してください。');
   return rpc('reading_complete_walltalk',{ids});
 }
 async function retryDeletion() {
   const paths=await rpc('reading_pending_deletions',{max_rows:100});
   if(!Array.isArray(paths)||paths.length>100||new Set(paths).size!==paths.length||paths.some(p=>typeof p!=='string'||!/^[0-9a-f]{64}[.]jpg$/.test(p)))throw Error('削除対象の形式が不正です。');
   if(!paths.length)return {requested:0,absent:0,more:false};
   // Storage API, never DELETE from storage.objects. RLS checks every key.
   // A non-2xx or interruption leaves the durable queue available for retry.
   await request('/storage/v1/object/reading-captures',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({prefixes:paths})});
   const result=await rpc('reading_confirm_deletion',{paths});
   if(!Number.isInteger(result?.absent)||result.absent<0||result.absent>paths.length)throw Error('削除結果を確認できません。');
   return {requested:paths.length,absent:result.absent,more:paths.length===100||result.absent!==paths.length};
 }
 return {complete,retryDeletion,usage:()=>rpc('reading_storage_usage')};
}
