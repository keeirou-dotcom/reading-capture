// Actual local Supabase Auth, PostgREST and Storage integration test.
// No production URLs, credentials or files. Only the disposable local stack.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {walltalkApi} from '../walltalk-api.mjs';

const base='http://127.0.0.1:54321';
const db='postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const env=Object.fromEntries(execFileSync('supabase',['status','-o','env'],{encoding:'utf8'}).split('\n').map(x=>x.match(/^([A-Z_]+)="([^"]*)"$/)).filter(Boolean).map(m=>[m[1],m[2]]));
const anon=env.ANON_KEY||env.PUBLISHABLE_KEY;
const admin=env.SERVICE_ROLE_KEY||env.SECRET_KEY;
assert(anon&&admin,'local keys unavailable');
assert.equal(new URL(env.API_URL||base).hostname,'127.0.0.1','refuse remote service');
const runSql=sql=>execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-At','-c',sql],{encoding:'utf8'}).trim();
const raw=(path,key,token,init={})=>fetch(base+path,{...init,headers:{apikey:key,Authorization:'Bearer '+token,...init.headers}});
const json=(method,body)=>({method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
async function ok(res){if(!res.ok)throw Error('HTTP '+res.status+' '+(await res.text()).slice(0,600));return res;}
async function login(email){
 const password=randomUUID()+'aA1!';
 const created=await ok(await raw('/auth/v1/admin/users',admin,admin,json('POST',{email,password,email_confirm:true})));
 const user=await created.json();
 const session=await (await ok(await raw('/auth/v1/token?grant_type=password',anon,anon,json('POST',{email,password})))).json();
 assert.equal(session.user.id,user.id);
 return {id:user.id,token:session.access_token};
}
const owner=await login('walltalk-owner@example.test');
const other=await login('walltalk-other@example.test');
assert(/^[0-9a-f-]{36}$/.test(owner.id));
runSql("insert into reading_private.owner(user_id) values ('"+owner.id+"')");
const ownerRequest=async(path,init)=>ok(await raw(path,anon,owner.token,init));
const api=walltalkApi(ownerRequest);
const jpeg=(await import('node:fs')).readFileSync('cloud/tests/test-image.jpg');
const h=b=>createHash('sha256').update(b).digest('hex');
// JPEG comment segment inserted before EOI for distinct valid synthetic images.
function variant(n){assert(jpeg.subarray(-2).equals(Buffer.from([255,217])));return Buffer.concat([jpeg.subarray(0,-2),Buffer.from([255,254,0,3,n]),jpeg.subarray(-2)]);}
const images=[1,2,3].map(variant),hashes=images.map(h);
const file=p=>'/storage/v1/object/reading-captures/'+p+'.jpg';
for(let i=0;i<images.length;i++)await ownerRequest(file(hashes[i]),{method:'POST',headers:{'Content-Type':'image/jpeg','x-upsert':'false'},body:images[i]});
const id1='1'.repeat(64),id2='2'.repeat(64);
const entries=[{id:id1,book_id:'book-a',title:'Synthetic',last_page:10,note:'keep note',capture_count:2,image_hashes:hashes.slice(0,2)},{id:id2,book_id:'book-a',title:'Synthetic',last_page:20,note:'keep second',capture_count:1,image_hashes:[hashes[0]]}];
await ownerRequest('/rest/v1/reading_entries',json('POST',entries));
const before=await api.usage();assert.equal(Number(before.objects),3);assert.equal(Number(before.bytes),images.reduce((n,b)=>n+b.length,0));
async function present(hash){const r=await raw(file(hash),anon,owner.token);if(!r.ok)return false;assert.equal(h(Buffer.from(await r.arrayBuffer())),hash);return true;}
async function tryRemove(hash,who=owner){return raw('/storage/v1/object/reading-captures',anon,who.token,json('DELETE',{prefixes:[hash+'.jpg']}));}
for(const hash of hashes)assert(await present(hash));
// Explicit attempts to delete live/shared and orphaned objects must not remove them.
await tryRemove(hashes[0]);await tryRemove(hashes[2]);assert(await present(hashes[0]));assert(await present(hashes[2]));
assert.equal((await api.complete([id1])).completed,1);
assert(await present(hashes[1]),'completion must not itself physically delete');
const queued=await (await ownerRequest('/rest/v1/rpc/reading_pending_deletions',json('POST',{max_rows:100}))).json();
assert.deepEqual(queued,[hashes[1]+'.jpg']);
const denial=await raw('/rest/v1/rpc/reading_complete_walltalk',anon,other.token,json('POST',{ids:[id2]}));assert(!denial.ok);
await tryRemove(hashes[1],other);assert(await present(hashes[1]),'other user removed image');
const noAuth=await raw('/rest/v1/rpc/reading_complete_walltalk',anon,anon,json('POST',{ids:[id2]}));assert(!noAuth.ok);
// Simulate losing the successful DELETE response: durable queue must remain.
const interrupted=walltalkApi(async(path,init)=>{const res=await ownerRequest(path,init);if(init.method==='DELETE')throw Error('simulated lost response');return res;});
await assert.rejects(interrupted.retryDeletion(),/simulated lost response/);
assert(!(await present(hashes[1])));assert(await present(hashes[0]));assert(await present(hashes[2]));
assert.equal((await api.retryDeletion()).absent,1);
assert.equal((await api.retryDeletion()).requested,0);
const after=await api.usage();assert.equal(Number(after.objects),2);assert.equal(Number(after.bytes),Number(before.bytes)-images[1].length);
assert.equal((await api.complete([id1])).completed,0);
assert.equal((await api.complete([id2])).completed,1);
assert.equal((await api.retryDeletion()).absent,1);
assert(!(await present(hashes[0])));assert(await present(hashes[2]));
const final=await api.usage();assert.equal(Number(final.objects),1);assert.equal(Number(final.bytes),images[2].length);
const rows=await (await ownerRequest('/rest/v1/reading_entries?select=id,last_page,note,capture_count,image_hashes,walltalk_completed_at&order=id',{method:'GET'})).json();
assert.equal(rows.length,2);assert.equal(rows[0].note,'keep note');assert.equal(rows[1].last_page,20);assert.equal(rows[0].capture_count,2);assert(rows.every(r=>r.walltalk_completed_at&&r.image_hashes.length===0));
const reupload=await raw(file(hashes[0]),anon,owner.token,{method:'POST',headers:{'Content-Type':'image/jpeg','x-upsert':'false'},body:images[0]});assert(!reupload.ok,'retired path reupload allowed');
const bad=await raw('/rest/v1/reading_entries',anon,owner.token,json('POST',{...entries[0],id:'3'.repeat(64),capture_count:1,image_hashes:[hashes[0]]}));assert(!bad.ok);
console.log('Actual local Supabase Storage assertions passed: upload/read, reference protection, anonymous/other-user denial, lost response retry, retired path rejection, history retention and byte accounting.');

 // Race a new sync against completion, using distinct synthetic keys.
 // Either order is valid, but an active reference must never point to a deleted image.
 for(let i=4;i<10;i++){
  const bytes=variant(i),hash=h(bytes),first=h(Buffer.from('race-first-'+i)),second=h(Buffer.from('race-second-'+i));
  const make=id=>({id,book_id:'race-book',title:'Race',last_page:i,note:'keep',capture_count:1,image_hashes:[hash]});
  await ownerRequest(file(hash),{method:'POST',headers:{'Content-Type':'image/jpeg','x-upsert':'false'},body:bytes});
  await ownerRequest('/rest/v1/reading_entries',json('POST',make(first)));
  const [completed,insert]=await Promise.all([api.complete([first]),raw('/rest/v1/reading_entries',anon,owner.token,json('POST',make(second)))]);
  assert.equal(completed.completed,1);
  await api.retryDeletion();
  const active=await (await ownerRequest('/rest/v1/reading_entries?select=id,image_hashes&id=eq.'+second,{method:'GET'})).json();
  if(insert.ok){assert.equal(active.length,1);assert.deepEqual(active[0].image_hashes,[hash]);assert(await present(hash),'race deleted live reference');await api.complete([second]);await api.retryDeletion();}
  else{assert.equal(active.length,0);assert(!(await present(hash)));}
  assert(!(await present(hash)),'retired image remained after retry');
 }
 // Existing MCP lookup retains metadata and reports zero stored images after completion.
 const lookup=async(tool,book,term=null)=>runSql("select public.reading_lookup('"+tool+"','"+book+"',"+(term?"'"+term+"'":"null")+",20,0)::text");
 const sessions=JSON.parse(await lookup('get_reading_sessions','book-a'));
 assert.equal(sessions.length,2);assert(sessions.every(x=>x.stored_images===0));assert(sessions.some(x=>x.note==='keep note'));
 const progress=JSON.parse(await lookup('get_reading_progress','book-a'));
 assert.equal(progress[0].last_page,20);assert.equal(progress[0].note,'keep second');
 for(const tool of ['get_books','get_book_details','get_recent_captures','search_reading_notes']){
  const data=JSON.parse(await lookup(tool,'book-a',tool==='search_reading_notes'?'keep':null));assert(data.length>0,tool+' returned no records');
 }
 console.log('Concurrent sync/completion and six existing reading lookup regressions passed.');
