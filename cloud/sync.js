import {parseBook,candidates} from './incoming.mjs';
import {walltalkApi} from './walltalk-api.mjs';
const element = id => document.getElementById(id);
const status = message => { element('cloudStatus').textContent = message; };
const prefix = 'reading-cloud-v1:';
const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '');
const encoder = new TextEncoder();
let settings;
let token = null, expiry = 0, refreshing, activeBook;
let busyCloud = false;
let autoEnabled=false, autoGeneration=0, autoRunning=false, autoController=null, autoBook=null;
const prepared=new WeakMap();
const hashCache=new WeakMap();
function hashBlob(blob){if(!hashCache.has(blob))hashCache.set(blob,blob.arrayBuffer().then(digest).then(hex).catch(error=>{hashCache.delete(blob);throw error;}));return hashCache.get(blob);}
function autoStatus(message){element('autoUploadStatus').textContent=message;}
function stopAuto(){autoEnabled=false;autoBook=null;autoGeneration++;autoController?.abort();element('autoUpload').checked=false;autoStatus('自動送信は停止中です。送信済み画像は非公開Storageに残ります。');}
async function uploadImage(blob,hash,signal){
  if(blob.type!=='image/jpeg'||blob.size>8*1024*1024)throw Error('画像保存はJPEG・1枚8 MiBまでです。');
  const filename=hash+'.jpg';
  const info=await request('/storage/v1/object/info/reading-captures/'+filename,{method:'GET',signal},[400,404,405]);
  if(info.ok)return 'skipped';
  const response=await request('/storage/v1/object/reading-captures/'+filename,{method:'POST',signal,headers:{'Content-Type':'image/jpeg','x-upsert':'false'},body:blob},[400,409]);
  if(response.ok)return 'sent';
  const failure=await response.json();
  if(failure.error==='Duplicate'||failure.code==='Duplicate'||failure.message==='The resource already exists')return 'skipped';
  throw Error('画像を登録できませんでした。再試行できます。');
}
async function pumpAuto(){
  if(autoEnabled && (currentBook()?.id!==autoBook||!element('includeImages').checked)){stopAuto();return;}
  if(!autoEnabled||autoRunning||busyCloud||!token)return;
  autoRunning=true;const generation=autoGeneration;
  const controller=new AbortController();autoController=controller;
  try{
    while(autoEnabled&&generation===autoGeneration&&!busyCloud){
      if(currentBook()?.id!==autoBook||!element('includeImages').checked){stopAuto();break;}
      const pending=photos.map(p=>p.blob).filter(b=>!prepared.has(b)).slice(0,2);
      if(!pending.length)break;
      const results=await Promise.allSettled(pending.map(async blob=>{
        const hash=await hashBlob(blob);
        if(controller.signal.aborted||!autoEnabled||generation!==autoGeneration||currentBook()?.id!==autoBook||!element('includeImages').checked||!photos.some(p=>p.blob===blob))return;
        await uploadImage(blob,hash,controller.signal);
        if(!controller.signal.aborted)prepared.set(blob,true);
      }));
      if(generation!==autoGeneration)break;
      const failed=results.some(r=>r.status==='rejected');
      autoStatus('先行保存 '+photos.filter(p=>prepared.has(p.blob)).length+' / '+photos.length+' 枚'+(failed?'。未送信分は同期ボタンで再試行できます。':''));
      if(failed)break;
    }
  }finally{autoRunning=false;if(autoController===controller)autoController=null;}
}
function saveDraft() {
  if (!activeBook) return;
  localStorage.setItem(prefix+'fields:'+activeBook,JSON.stringify({page:element('readPage').value,note:element('readNote').value,images:element('includeImages').checked}));
}
function restoreDraft() {
  const id=currentBook()?.id;
  if(id===activeBook)return;
  saveDraft();activeBook=id;
  let d={};try{d=JSON.parse(localStorage.getItem(prefix+'fields:'+id)||'{}');}catch{}
  element('readPage').value=d.page||'';
  element('readNote').value=d.note||'';
  element('includeImages').checked=d.images===true;
}
function loadSession(){
  let d=null;try{d=JSON.parse(localStorage.getItem(prefix+'session')||'null');}catch{}
  token=d?.access_token||null;expiry=d?.expiry||0;return d;
}
function setSession(d){
  if(!d.access_token||!d.refresh_token||!Number.isFinite(Number(d.expires_in)))throw Error('認証情報が不完全です。');
  localStorage.setItem(prefix+'session',JSON.stringify({access_token:d.access_token,refresh_token:d.refresh_token,expiry:Date.now()+Number(d.expires_in)*1000}));
  sessionStorage.removeItem(prefix+'token');loadSession();
}
function clearSession(){localStorage.removeItem(prefix+'session');sessionStorage.removeItem(prefix+'token');loadSession();}
async function ensureSession(){
  if(refreshing)return refreshing;
  const d=loadSession();
  if(d&&expiry>Date.now()+60000)return;
  if(!d)throw Error('初回のGoogle認証をしてください。入力内容は保持されます。');
  const refresh=async()=>{
    const current=loadSession();
    if(current&&expiry>Date.now()+60000)return;
    if(!current)throw Error('Googleで再認証してください。');
    const {url,publishableKey}=await config();
    const r=await fetch(url+'/auth/v1/token?grant_type=refresh_token',{method:'POST',redirect:'error',cache:'no-store',headers:{apikey:publishableKey,'Content-Type':'application/json'},body:JSON.stringify({refresh_token:current.refresh_token})});
    if(!r.ok){
      if(r.status===400||r.status===401){if(loadSession()?.refresh_token===current.refresh_token)clearSession();throw Error('認証が失効しました。Googleで再認証してください。入力内容は保持されます。');}
      throw Error('認証更新に失敗しました。再試行してください。');
    }
    setSession(await r.json());
  };
  refreshing=(navigator.locks?navigator.locks.request(prefix+'refresh',refresh):refresh()).finally(()=>{refreshing=null;});
  return refreshing;
}
const callback = new URL(location.pathname, location.origin).href;

async function config() {
  if (!settings) {
    const local = await (await fetch(new URL('./config.json', import.meta.url), {cache:'no-store'})).json();
    if (local.publicConfig) {
      const response = await fetch(local.publicConfig, {cache:'no-store',redirect:'error',credentials:'omit'});
      if (!response.ok) throw Error('クラウド接続設定を取得できません。');
      const published = await response.json();
      if (published.url !== local.url || !published.publishableKey?.startsWith('sb_publishable_')) {
        throw Error('クラウド接続設定を確認してください。');
      }
      settings = published;
    } else settings = local;
  }
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(settings.url) || !settings.publishableKey) {
    throw Error('この配布先のクラウド接続は準備中です。');
  }
  return settings;
}
async function request(path, init, allowed = []) {
  if (!path.startsWith('/auth/v1/token')) await ensureSession();
  const {url, publishableKey} = await config();
  if(init.signal?.aborted)throw new DOMException('Cancelled','AbortError');
  const response = await fetch(url + path, {...init, redirect:'error', cache:'no-store', headers:{
    apikey:publishableKey, ...(token ? {Authorization:'Bearer ' + token} : {}), ...init.headers
  }});
  if (!response.ok && !allowed.includes(response.status)) {
    throw Error(response.status === 401 || response.status === 403 ?
      '本人認証と読書用の利用許可を確認してください。' : '通信に失敗しました（HTTP ' + response.status + '）。同じ内容で再試行できます。');
  }
  return response;
}
async function login() {
  restoreDraft();saveDraft();
  const {url} = await config();
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  sessionStorage.setItem(prefix + 'pkce', verifier);
  const target = new URL('/auth/v1/authorize', url);
  target.search = new URLSearchParams({provider:'google', redirect_to:callback,
    code_challenge_method:'s256', code_challenge:base64url(await digest(encoder.encode(verifier)))});
  location.assign(target);
}
async function finishLogin() {
  const url = new URL(location.href);
  const code = url.searchParams.get('code');
  const verifier = sessionStorage.getItem(prefix + 'pkce');
  if (!code || !verifier) return;
  url.searchParams.delete('code');
  history.replaceState(null, '', url);
  sessionStorage.removeItem(prefix + 'pkce');
  const response = await request('/auth/v1/token?grant_type=pkce', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify({auth_code:code, code_verifier:verifier})});
  setSession(await response.json());
  status('本人認証が完了しました。');
}
// Book master is authoritative; do not upload unresolved local books.
const bookRpc=async(name,args={})=>(await request('/rest/v1/rpc/'+name,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args)})).json();
let catalog=[];
async function readCatalog(){
 const all=[];
 for(let offset=0;offset<=100000;offset+=100){
  const batch=await bookRpc('reading_book_catalog',{max_rows:100,row_offset:offset});
  if(!Array.isArray(batch)||batch.some(b=>!b||typeof b.book_id!=='string'||typeof b.title!=='string'||!['active','archived','merged'].includes(b.state)))throw Error('書籍一覧の形式が不正です。');
  all.push(...batch);if(batch.length<100)return all;
 }
 throw Error('書籍一覧が多すぎます。');
}
function commitLibrary(next,selectedId){
 const previous=books.slice(),previousId=currentBook()?.id;
 // Preserve the old cache for recovery; never copy it to the server.
 localStorage.setItem(BOOKS_KEY+':backup',JSON.stringify(previous));
 try{
  books=next;storeBooks();if(selectedId)localStorage.setItem(SELECTED_BOOK_KEY,selectedId);
  renderBooks();restoreDraft();
 }catch(error){books=previous;storeBooks();if(previousId)localStorage.setItem(SELECTED_BOOK_KEY,previousId);renderBooks();throw error;}
}
async function refreshLibrary({resolveLocal=false}={}){
 await ensureSession();const local=books.map(b=>({...b})), selected=currentBook()?.id;
 const server=await readCatalog();const map=new Map(server.map(b=>[b.book_id,b]));
 const next=new Map();let selection=selected, unresolved=0;const remaps=[];
 const add=(id,name,url)=>{const existing=next.get(id);if(existing?.url&&url&&existing.url!==url){throw Error('同じ書籍の端末内リンクが競合しています。元の一覧を保持しました。');}next.set(id,{id,name,url:existing?.url||url||''});};
 for(const b of local){
  let row=map.get(b.id);
  if(!row&&resolveLocal){
   // Local-only books need explicit authorization before cloud registration.
   if(confirm('「'+b.name+'」をクラウドと照合・登録しますか？')){
    const result=await bookRpc('reading_register_book',{requested_id:b.id,book_title:b.name,allow_same_title:false});
    if(result.status==='choose_existing'){
     const choices=result.candidates.filter(x=>x.state==='active');
     const answer=prompt('「'+b.name+'」の既存候補を選択してください。\n'+choices.map((c,i)=>(i+1)+': '+c.title+' ['+c.book_id+']').join('\n')+'\n0: 別の書籍として登録（キャンセルで保留）');
     if(answer==='0'&&confirm('同名の別の書籍として登録しますか？')){
      const created=await bookRpc('reading_register_book',{requested_id:b.id,book_title:b.name,allow_same_title:true});
      row={book_id:created.book_id,title:created.title,state:created.state,merged_into:created.merged_into};
     }else if(answer!==null&&/^[1-9][0-9]*$/.test(answer)&&choices[Number(answer)-1])row=map.get(choices[Number(answer)-1].book_id);
    }else if(['existing','created'].includes(result.status))row={book_id:result.book_id,title:result.title,state:result.state,merged_into:result.merged_into};
   }
  }
  if(row?.state==='merged')row=map.get(row.merged_into);
  if(row?.state==='active'){
   add(row.book_id,row.title,b.url);
   if(b.id!==row.book_id)remaps.push([b.id,row.book_id]);
   if(selected===b.id)selection=row.book_id;
  }else{add(b.id,b.name,b.url);unresolved++;}
 }
 catalog=await readCatalog();
 for(const b of catalog.filter(x=>x.state==='active'))add(b.book_id,b.title,'');
 // Do not overwrite a concurrently edited local library.
 if(JSON.stringify(local)!==JSON.stringify(books))throw Error('書籍一覧が変更されました。再取得してください。');
 if(currentBook()?.id!==selected)throw Error('選択書籍が変わりました。再取得してください。');
 saveDraft();
 for(const [from,to] of remaps){
  const oldKey=prefix+'fields:'+from,newKey=prefix+'fields:'+to;
  const oldValue=localStorage.getItem(oldKey),newValue=localStorage.getItem(newKey);
  // Preserve both drafts; never overwrite differing destination inputs.
  if(oldValue&&!newValue)localStorage.setItem(newKey,oldValue);
  else if(oldValue&&newValue&&oldValue!==newValue)element('bookCloudStatus').textContent='元の入力は旧IDの端末保存に保持されています。';
 }
 commitLibrary([...next.values()],selection);
 element('bookCloudStatus').textContent='クラウド '+catalog.filter(b=>b.state==='active').length+'冊。未照合 '+unresolved+'冊。未照合の本は同期前に照合してください。';
}
async function requireResolvedBook(book){
 const rows=await readCatalog();const row=rows.find(b=>b.book_id===book?.id);
 if(!row||row.state!=='active'||row.title!==book.name)throw Error('先にクラウドの書籍一覧を取得し、書籍ID・書名を照合してください。');
 return row;
}
async function mergeLibrary(){
 await refreshLibrary();
 const active=catalog.filter(b=>b.state==='active');
 const label=active.map((b,i)=>(i+1)+': '+b.title+'（記録'+b.sessions+'件・画像'+b.stored_images+'枚） ['+b.book_id+']').join('\n');
 const choose=message=>{const a=prompt(message+'\n'+label);return a!==null&&/^[1-9][0-9]*$/.test(a)?active[Number(a)-1]:null;};
 const source=choose('統合元（重複側）を選択');if(!source)return;
 const target=choose('統合先（正しい側）を選択');if(!target||source.book_id===target.book_id)return;
 const records=[];
 for(let offset=0;;offset+=100){const batch=await bookRpc('reading_book_records',{book:source.book_id,max_rows:100,row_offset:offset,include_isolated:false});if(!Array.isArray(batch))throw Error('履歴形式が不正です。');records.push(...batch);if(batch.length<100)break;if(offset>=100000)throw Error('履歴が多すぎます。');}
 const isolated=[];
 for(const e of records.filter(e=>e.book_id===source.book_id&&e.last_page===null&&e.capture_count===0&&e.stored_images===0&&!e.walltalk_completed_at)){
  if(confirm('画像・ページなしの記録「'+(e.note||'メモなし')+'」を通常履歴から隔離しますか？ 削除はしません。'))isolated.push(e.id);
 }
 if(!confirm('「'+source.title+'」['+source.book_id+'] → 「'+target.title+'」['+target.book_id+'] に統合します。隔離 '+isolated.length+'件。記録・画像は削除しません。よろしいですか？'))return;
 await bookRpc('reading_merge_book',{source_id:source.book_id,target_id:target.book_id,isolated_ids:isolated});
 await refreshLibrary();
}
async function undoLibrary(){
 catalog=await readCatalog();const merged=catalog.filter(b=>b.state==='merged');
 const a=prompt('統合を戻す書籍を選択\n'+merged.map((b,i)=>(i+1)+': '+b.title+' ['+b.book_id+']').join('\n'));
 const row=a!==null&&/^[1-9][0-9]*$/.test(a)?merged[Number(a)-1]:null;
 if(!row||!confirm('統合を解除します。削除済み画像は復元できません。よろしいですか？'))return;
 await bookRpc('reading_undo_book_merge',{source_id:row.book_id});await refreshLibrary();
}
async function sync() {
  const started=performance.now();
  await config();
  restoreDraft();saveDraft();
  await ensureSession();
  const authMs=performance.now()-started;
  const book = currentBook();
  if (!book) throw Error('本ライブラリーから本を選んでください。');
  await requireResolvedBook(book);
  if(currentBook()?.id!==book.id||currentBook()?.name!==book.name)throw Error('書籍が変更されました。再試行してください。');
  const raw = element('readPage').value;
  const page = raw ? Number(raw) : null;
  if (!element('readPage').validity.valid || (raw && !Number.isSafeInteger(page))) throw Error('ページ番号を確認してください。');
  const note = element('readNote').value.trim();
  const captured = photos.map(photo => photo.blob);
  const withImages = element('includeImages').checked;
  if (!captured.length && !note && !page) throw Error('ページ、メモ、撮影画像のいずれかが必要です。');
  const hashStarted=performance.now();
  const hashes = [];
  for (const blob of captured) {
    if (withImages && (blob.type !== 'image/jpeg' || blob.size > 8*1024*1024)) throw Error('画像保存はJPEG・1枚8 MiBまでです。');
    hashes.push(await hashBlob(blob));
  }
  const payload = {book_id:book.id, title:book.name, last_page:page, note, capture_count:captured.length,
    image_hashes:withImages ? hashes : []};
  const draftKey = prefix + 'draft:' + book.id;
  let draft = localStorage.getItem(draftKey);
  if (!draft) { draft = crypto.randomUUID(); localStorage.setItem(draftKey, draft); }
  const id = hex(await digest(encoder.encode(JSON.stringify([draft,payload,hashes]))));
  // Identical snapshots are idempotent, even after reload or an interrupted request.
  // Check completed snapshot before upload: retired exact bytes cannot be uploaded again.
  const existing=await request('/rest/v1/reading_entries?'+new URLSearchParams({select:'id,walltalk_completed_at',id:'eq.'+id}),{method:'GET'});
  const existingRows=await existing.json();
  if(!Array.isArray(existingRows))throw Error('同期状態を確認できません。');
  if(existingRows.some(e=>e.walltalk_completed_at)){status('この記録は壁打ち済みです。新しい読書セッションで再撮影してください。');return;}
  const hashMs=performance.now()-hashStarted;
  const uploadStarted=performance.now();
  let skipped=0, sent=0;
  if (withImages) {
    let completed=0;
    const upload=async(blob,i)=>{
      const result=await uploadImage(blob,hashes[i]);
      if(result==='sent')sent++;else skipped++;
      prepared.set(blob,true);
      status('画像同期中 '+(++completed)+' / '+captured.length+' 枚（再送省略 '+skipped+'）');
    };
    for(let i=0;i<captured.length;i+=3){
      const results=await Promise.allSettled(captured.slice(i,i+3).map((blob,j)=>upload(blob,i+j)));
      const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;
    }
  }
  const uploadMs=performance.now()-uploadStarted;
  const recordStarted=performance.now();
  await request('/rest/v1/reading_entries?on_conflict=id',{method:'POST',
    headers:{'Content-Type':'application/json',Prefer:'resolution=ignore-duplicates,return=minimal'},
    body:JSON.stringify({id,...payload})});
  if (typeof resetWalltalk === 'function') resetWalltalk();
  status('「' + book.name + '」の読書記録を同期しました。撮影 ' + captured.length + ' 枚、画像保存 ' + payload.image_hashes.length + ' 枚。所要 '+((performance.now()-started)/1000).toFixed(1)+' 秒。画像送信 '+sent+' 枚、再送省略 '+skipped+' 枚。内訳：認証・設定 '+(authMs/1000).toFixed(1)+'秒、画像識別 '+(hashMs/1000).toFixed(1)+'秒、画像確認・送信 '+(uploadMs/1000).toFixed(1)+'秒、記録登録 '+((performance.now()-recordStarted)/1000).toFixed(1)+'秒。');
}
function bind(id, action) {
  element(id).onclick = async () => {
    if(busyCloud)return;
    busyCloud=true;element(id).disabled = true;
    if(id==='cloudSync' && autoRunning){autoGeneration++;autoController?.abort();}
    if(id!=='cloudSync')stopAuto();
    try { await action(); } catch (error) {status(error.message);}
    finally {busyCloud=false;element(id).disabled = false; element('cloudLogout').hidden = !token;}
  };
}
bind('newReading', async () => {
  const book = currentBook();
  if (!book) throw Error('本を選択してください。');
  localStorage.setItem(prefix+'draft:'+book.id, crypto.randomUUID());
  element('readPage').value = '';
  element('readNote').value = '';
  element('includeImages').checked = false;
  saveDraft();
  status('新しいセッションです。現在の撮影セットを確認してください。');
});
bind('cloudLogin', login);
bind('cloudSync', sync);
bind('bookCloudRefresh',()=>refreshLibrary({resolveLocal:true}));
bind('bookMerge',mergeLibrary);
bind('bookUndoMerge',undoLibrary);
window.readingBookBusy=()=>busyCloud||autoRunning;
window.readingRenameBook=async(book,name)=>{
 if(busyCloud||autoRunning)throw Error('同期処理中です。');
 busyCloud=true;
 try{
  const rows=await readCatalog();const row=rows.find(b=>b.book_id===book.id);
  if(!row)return;
  if(row.state!=='active')throw Error('先にクラウド書籍一覧を取得してください。');
  if(row.title!==name)await bookRpc('reading_rename_book',{book:book.id,new_title:name});
 }finally{busyCloud=false;}
};
bind('cloudLogout', async () => {
  try { await request('/auth/v1/logout?scope=local', {method:'POST'}); }
  finally {clearSession();resetWalltalk();}
  status('ログアウトしました。');
});
restoreDraft();
for(const id of ['readPage','readNote','includeImages'])element(id).addEventListener('input',saveDraft);
element('bookSelect').addEventListener('change',()=>{stopAuto();restoreDraft();});
element('includeImages').addEventListener('change',()=>{if(!element('includeImages').checked)stopAuto();});
element('autoUpload').addEventListener('change',()=>{
  if(!element('autoUpload').checked){stopAuto();return;}
  if(!element('includeImages').checked||!currentBook()||!token||!catalog.some(b=>b.book_id===currentBook().id&&b.state==='active'&&b.title===currentBook().name)){stopAuto();autoStatus('先に本を選択し、本人認証と画像保存のチェックを済ませてください。');return;}
  autoEnabled=true;autoBook=currentBook().id;autoGeneration++;autoStatus('撮影中の先行保存を開始します。');void pumpAuto();
});
window.addEventListener('reading-photos-changed',()=>{void pumpAuto();});
window.addEventListener('pagehide',stopAuto);
window.addEventListener('storage',e=>{if(e.key===prefix+'session'&&!e.newValue){stopAuto();resetWalltalk();}});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveDraft();});
loadSession();

// Returning from the existing Google sign-in keeps only the proposed title in this tab.
const importKey=prefix+'incoming';
function receiveBook(){
  let hash=location.hash;
  if(hash.startsWith('#book?'))history.replaceState(null,'',location.pathname+location.search);
  else if(new URLSearchParams(location.search).has('code')&&sessionStorage.getItem(prefix+'pkce')){
    hash=sessionStorage.getItem(importKey)||'';
  }
  sessionStorage.removeItem(importKey);
  const proposal=parseBook(hash);
  if(!proposal)return;
  const panel=element('incomingBook'),options=element('incomingOptions');
  const note=message=>{element('incomingStatus').textContent=message;};
  const {title,author}=proposal;
  element('incomingTitle').textContent=title;
  element('incomingAuthor').textContent=author;
  panel.hidden=false;
  element('incomingClose').onclick=()=>{panel.hidden=true;};
  note('書籍一覧を確認しています。');
  function button(label,action){
    const btn=document.createElement('button');
    btn.type='button';btn.textContent=label;btn.className='primary';
    btn.onclick=async()=>{
      if(busyCloud||autoRunning||busy){note('処理が終わってからもう一度お試しください。');return;}
      busyCloud=true;
      element('incomingClose').disabled=true;
      btn.disabled=true;
      try{await action();}
      catch(error){note(error.message);options.replaceChildren();button('一覧を再確認',reload);}
      finally{busyCloud=false;btn.disabled=false;element('incomingClose').disabled=false;}
    };
    options.append(btn);
  }
  function safeToSwitch(){
    if(photos.length||!storageOK||busy||autoEnabled||!element('bookEditor').hidden)
      throw Error('撮影中の画像や編集中の本を確認し、自動送信をオフにしてから一覧を再確認してください。');
  }
  function select(id){
    safeToSwitch();
    const b=books.find(b=>b.id===id);
    if(!b)throw Error('書籍一覧が更新されました。再確認してください。');
    saveDraft();
    localStorage.setItem(SELECTED_BOOK_KEY,id);
    renderBooks();restoreDraft();
    options.replaceChildren();
    note('「'+b.name+'」を選択しました。撮影できます。');
  }
  async function reload(){
    await photoRestore;
    if(loadSession()?.access_token)await refreshLibrary();
    display();
  }
  function display(){
    options.replaceChildren();
    if(!token){
      note('Googleで本人認証すると登録済みの本を照合できます。書名だけを書籍一覧に保存します。');
      button('Googleで本人認証して照合',async()=>{
        sessionStorage.setItem(importKey,hash);
        await login();
      });
      return;
    }
    const {exact,related}=candidates(title,books);
    for(const b of [...exact,...related]){
      const registered=catalog.some(c=>c.state==='active'&&c.book_id===b.id);
      button((registered?'登録済み':'端末のみ')+' ・ '+b.name+(exact.length>1?' ［'+b.id.slice(-6)+'］':'')+' を選ぶ',()=>select(b.id));
    }
    if(exact.length){note('同じ書名の本があります。登録済みの本を選んでください。');return;}
    note((related.length?'似た書名があります。別の本か確認してください。':'同じ書名は見つかりませんでした。')+' 登録するのは書名のみです。');
    button('この書名をクラウドに登録して選ぶ',async()=>{
      safeToSwitch();
      if(related.length&&!confirm('似た書名の本とは別に「'+title+'」を登録しますか？'))return;
      await ensureSession();
      safeToSwitch();
      if(candidates(title,books).exact.length)return display();
      const row=await bookRpc('reading_register_book',{
        requested_id:'book-'+crypto.randomUUID(),book_title:title,allow_same_title:false
      });
      await refreshLibrary();
      if(row.status==='choose_existing'){
        display();
        if(!candidates(title,books).exact.length){
          options.replaceChildren();
          note('同名の登録候補があります。本ライブラリーで確認してください。');
        }
        return;
      }
      if(!['created','existing'].includes(row.status))throw Error('登録結果を確認できません。');
      select(row.book_id);
    });
  }
  return {display,retry:()=>{note('本人認証または書籍一覧の確認が必要です。');button('再確認',reload);}};
}
let incoming;
try{incoming=receiveBook();}catch{ /* A storage error must not stop normal capture. */ }

busyCloud=true;
finishLogin().then(async()=>{
  if(token){await ensureSession();status('本人認証済みです。');await refreshLibrary();}
  if(incoming){await photoRestore;incoming.display();}
}).catch(error=>{status(error.message);incoming?.retry();})
  .finally(()=>{busyCloud=false;element('cloudLogout').hidden=!token;});

 
// Owner-only walltalk screen. No image bytes are loaded or duplicated here.
const walltalk = walltalkApi(request);
const walltalkPanel = element('walltalkPanel');
const walltalkRows = element('walltalkRows');
const walltalkStatus = element('walltalkStatus');
const walltalkUsage = element('walltalkUsage');
const walltalkSummary = element('walltalkSummary');
const walltalkLoad = element('walltalkLoad');
const walltalkComplete = element('walltalkComplete');
const walltalkRetry = element('walltalkRetry');
let walltalkBook = null, walltalkEntries = [], walltalkGeneration = 0, walltalkBusy = false, walltalkReady = false;
function invalidatePrompt() { window.dispatchEvent(new Event('reading-selection-changed')); }
function updateWalltalkControls() {
  const selected = walltalkEntries.filter(x=>x.input.checked);
  const pending = selected.filter(x=>!x.entry.walltalk_completed_at);
  walltalkSummary.textContent = '選択 '+selected.length+'件 / 未実施 '+pending.length+'件 / 保存画像 '+selected.reduce((n,x)=>n+x.entry.stored_images,0)+'枚（記録ごとの合計）';
  walltalkLoad.disabled=walltalkBusy;
  walltalkComplete.disabled=walltalkBusy||!walltalkReady||!pending.length||pending.length>100;
  walltalkRetry.disabled=walltalkBusy||!walltalkReady;
  for(const x of walltalkEntries)x.input.disabled=walltalkBusy;
}
function resetWalltalk() {
  walltalkGeneration++; walltalkBook=null; walltalkReady=false; walltalkEntries=[];
  walltalkRows.replaceChildren(); walltalkStatus.textContent=''; walltalkUsage.textContent='';
  invalidatePrompt();updateWalltalkControls();
}
window.addEventListener('reading-book-changed', resetWalltalk);
element('bookSelect').addEventListener('change', resetWalltalk);
window.readingWalltalkSelection = id => {
  if(walltalkBusy||!walltalkReady||walltalkBook!==id)throw Error('先に壁打ち対象の同期記録を読み込んでください。');
  const ids=walltalkEntries.filter(x=>x.input.checked).map(x=>x.entry.id);
  if(!ids.length||ids.length>100)throw Error('壁打ち対象を1〜100件選んでください。');
  return ids;
};
async function loadWalltalk(book, generation) {
  const rows=[];
  for(let offset=0;;offset+=50){
    const batch=await bookRpc('reading_book_records',{book:book.id,max_rows:50,row_offset:offset,include_isolated:false});
    if(!Array.isArray(batch))throw Error('読書履歴の形式が不正です。');
    rows.push(...batch);
    if(batch.length<50)break;
    if(offset>=100000)throw Error('履歴が多すぎます。');
  }
  const usage=await walltalk.usage();
  if(generation!==walltalkGeneration||currentBook()?.id!==book.id)return false;
  if(rows.some(e=>!e||!/^[0-9a-f]{64}$/.test(e.id)||!Number.isInteger(e.stored_images)||e.stored_images<0||e.stored_images>10||!('walltalk_completed_at' in e)))throw Error('読書履歴の形式が不正です。');
  walltalkRows.replaceChildren();walltalkEntries=[];
  for(const entry of rows){
    const label=document.createElement('label');label.className='walltalk-record';
    const input=document.createElement('input');input.type='checkbox';input.checked=!entry.walltalk_completed_at;
    const summary=document.createElement('span');
    summary.textContent=(entry.walltalk_completed_at?'壁打ち済み':'未実施')+' ｜ '+new Date(entry.registered_at).toLocaleString('ja-JP')+' ｜ '+(entry.last_page??'未入力')+'ページまで ｜ 保存画像 '+entry.stored_images+'枚 / 撮影 '+entry.capture_count+'枚 ｜ '+(entry.note||'メモなし');
    input.addEventListener('change',()=>{invalidatePrompt();updateWalltalkControls();});
    label.append(input,summary);walltalkRows.append(label);walltalkEntries.push({entry,input});
  }
  walltalkBook=book.id;walltalkReady=true;
  const bytes=Number(usage?.bytes),objects=Number(usage?.objects),orphans=Number(usage?.unreferenced_objects),retired=Number(usage?.retired_objects);
  if([bytes,objects,orphans,retired].every(n=>Number.isFinite(n)&&n>=0)){
    walltalkUsage.textContent='読書画像の全体容量：'+(bytes/1000000).toFixed(2)+' MB / '+objects+'枚。削除待ち実体 '+retired+'枚、その他の未紐づけ画像 '+Math.max(0,orphans-retired)+'枚（自動削除しません）。';
  }else walltalkUsage.textContent='保存容量を確認できませんでした。';
  walltalkStatus.textContent=rows.length?'未実施の記録を初期選択しました。壁打ち済みの記録も再選択できます（削除画像は再撮影が必要です）。':'同期記録がありません。';
  invalidatePrompt();updateWalltalkControls();return true;
}
async function withWalltalk(action,{reload=false}={}){
  if(walltalkBusy||busyCloud||autoRunning){walltalkStatus.textContent='同期・先行保存・別の操作が終わってから再試行してください。';return;}
  const book=currentBook();
  if(!book){walltalkStatus.textContent='本を選んでください。';return;}
  if(reload)resetWalltalk();
  const generation=walltalkGeneration;
  walltalkBusy=true;busyCloud=true;stopAuto();updateWalltalkControls();
  try{await action(book,generation);}
  catch(error){if(generation===walltalkGeneration){walltalkReady=false;invalidatePrompt();walltalkStatus.textContent=error.message+' 記録を再読み込みして状態を確認してください。';}}
  finally{walltalkBusy=false;busyCloud=false;updateWalltalkControls();}
}
walltalkLoad.onclick=()=>withWalltalk(loadWalltalk,{reload:true});
async function deleteQueued(){
  const result=await walltalk.retryDeletion();
  return '削除確認 '+result.absent+' / '+result.requested+'枚。'+(result.more?'残りがある可能性があります。再試行してください。':'今回の削除対象は確認済みです。');
}
walltalkComplete.onclick=()=>{
  if(walltalkBusy||busyCloud||!walltalkReady||currentBook()?.id!==walltalkBook)return;
  const pending=walltalkEntries.filter(x=>x.input.checked&&!x.entry.walltalk_completed_at);
  const ids=pending.map(x=>x.entry.id);
  if(!ids.length||ids.length>100)return;
  const count=pending.reduce((n,x)=>n+x.entry.stored_images,0);
  if(!confirm('選択した未実施 '+ids.length+'件を壁打ち完了にします。画像参照 '+count+'枚分を解除し、他の未実施記録で使わない画像と過去の削除待ち画像をクラウドから削除します。学びの整理・必要なGitHub保存は終わりましたか？ 削除画像は復元できません。'))return;
  void withWalltalk(async(book,generation)=>{
    const result=await walltalk.complete(ids);
    let message='壁打ち完了を登録しました（新規 '+result.completed+'件）。';
    try{message+=' '+await deleteQueued();}
    catch{message+=' 画像削除の確認が完了していません。削除再試行を使ってください。';}
    if(generation===walltalkGeneration){
      try{if(await loadWalltalk(book,generation))walltalkStatus.textContent=message;}
      catch{walltalkReady=false;walltalkStatus.textContent=message+' 記録を再読み込みしてください。';}
    }
  });
};
walltalkRetry.onclick=()=>{
  if(walltalkBusy||busyCloud||!walltalkReady)return;
  if(!confirm('全書籍の削除待ち画像を再試行します。未実施記録に紐づく画像と通常の未紐づけ画像は削除しません。よろしいですか？'))return;
  void withWalltalk(async(book,generation)=>{
    const message=await deleteQueued();
    if(generation===walltalkGeneration){
      try{if(await loadWalltalk(book,generation))walltalkStatus.textContent=message;}
      catch{walltalkReady=false;walltalkStatus.textContent=message+' 記録を再読み込みしてください。';}
    }
  });
};
walltalkPanel.addEventListener('toggle',()=>{if(walltalkPanel.open&&!walltalkReady&&!walltalkBusy&&!busyCloud&&currentBook())walltalkLoad.onclick();});
updateWalltalkControls();
