const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const html=fs.readFileSync('index.html','utf8');
const sync=fs.readFileSync('cloud/sync.js','utf8');
const library=html.slice(html.indexOf('function validChatURL'),html.indexOf('function currentBook'));
const cloud=sync.slice(sync.indexOf('const bookRpc='),sync.indexOf('async function sync()'));
function fixture(initial=[],rows=[]){
 const store=new Map(),alerts=[],calls=[],status={};
 const c=vm.createContext({URL,JSON,Map,Set,crypto:require('node:crypto').webcrypto,books:initial,BOOKS_KEY:'books',SELECTED_BOOK_KEY:'selected',prefix:'p:',alert:m=>alerts.push(m),confirm:()=>true,prompt:()=>null, msg:()=>{},renderBooks:()=>{},restoreDraft:()=>{},saveDraft:()=>{},currentBook:()=>c.books.find(b=>b.id===(store.get('selected')||initial[0]?.id)),localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v)},window:{},element:()=>status,ensureSession:async()=>{},request:async(path,init)=>{const args=JSON.parse(init.body);calls.push([path,args]);return {json:async()=>rows.slice(args.row_offset||0,(args.row_offset||0)+(args.max_rows||100))}}});
 vm.runInContext(library+'\n'+cloud,c);
 return {c,store,alerts,calls,status};
}
const data=(version,books)=>({size:100,text:async()=>JSON.stringify({format:'reading-capture-library',version,books})});
const plain=x=>JSON.parse(JSON.stringify(x));
test('v2 restores missing link without changing existing ID',async()=>{
 const {c}=fixture([{id:'old',name:'Book',url:''}]);
 await c.importBookLibrary(data(2,[{id:'old',name:'Book',url:'https://example.com/chat'}]));
 assert.equal(c.books[0].id,'old');assert.equal(c.books[0].url,'https://example.com/chat');
});
test('v2 does not overwrite conflicting link',async()=>{
 const {c}=fixture([{id:'old',name:'Book',url:'https://example.com/original'}]);
 await c.importBookLibrary(data(2,[{id:'old',name:'Book',url:'https://example.com/other'}]));
 assert.equal(c.books[0].url,'https://example.com/original');
});
test('v1 imports local candidate only and preserves existing same title link',async()=>{
 const {c}=fixture([{id:'old',name:'Book',url:'https://example.com/chat'}]);
 await c.importBookLibrary(data(1,[{name:'Book',url:'https://example.com/chat'}]));
 assert.equal(c.books.length,1);assert.equal(c.books[0].id,'old');
 await c.importBookLibrary(data(1,[{name:'Other',url:'https://example.com/other'}]));
 assert.equal(c.books.length,2);assert.ok(c.books[1].id);
});
test('cloud alias maps to canonical ID and keeps local link and draft',async()=>{
 const {c,store,calls}=fixture([{id:'duplicate',name:'Book',url:'https://example.com/chat'}],[{book_id:'duplicate',title:'Book',state:'merged',merged_into:'original'},{book_id:'original',title:'Book',state:'active'}]);
 store.set('p:fields:duplicate','draft');
 await c.refreshLibrary();
 assert.deepEqual(plain(c.books),[{id:'original',name:'Book',url:'https://example.com/chat'}]);
 assert.equal(store.get('selected'),'original');assert.equal(store.get('p:fields:original'),'draft');assert.equal(store.get('p:fields:duplicate'),'draft');
 assert.ok(calls.every(([p])=>p.endsWith('reading_book_catalog')));
});
test('conflicting alias links preserve old library and fail closed',async()=>{
 const initial=[{id:'duplicate',name:'Book',url:'https://example.com/a'},{id:'original',name:'Book',url:'https://example.com/b'}];
 const {c}=fixture(initial,[{book_id:'duplicate',title:'Book',state:'merged',merged_into:'original'},{book_id:'original',title:'Book',state:'active'}]);
 await assert.rejects(c.refreshLibrary(),/競合/);assert.deepEqual(plain(c.books),initial);
});
test('unresolved or stale title blocks cloud sync',async()=>{
 const {c}=fixture([],[{book_id:'original',title:'Book',state:'active'}]);
 await assert.rejects(c.requireResolvedBook({id:'missing',name:'Book'}),/照合/);
 await assert.rejects(c.requireResolvedBook({id:'original',name:'Old'}),/照合/);
 assert.equal((await c.requireResolvedBook({id:'original',name:'Book'})).book_id,'original');
});
test('module and classic script parse',()=>{
 for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))new vm.Script(m[1]);
 const result=require('node:child_process').spawnSync(process.execPath,['--input-type=module','--check'],{input:sync,encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
});
