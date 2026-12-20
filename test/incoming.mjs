import assert from 'node:assert/strict';
import {parseBook,candidates} from '../cloud/incoming.mjs';
assert.equal(parseBook('#access_token=abc'),null);
assert.equal(parseBook('#book?title=%00'),null);
assert.equal(parseBook('#book?title='+'本'.repeat(101)),null);
assert.deepEqual(parseBook('#book?title=A%26B%23&author=Y&url=bad&id=x'),{title:'A&B#',author:'Y'});
const books=[{name:'📕 テストの書名'},{name:'テストの書名　新版'},{name:'テストの書名'},{name:'別冊'}];
assert.deepEqual(candidates('テストの書名',books),{exact:[books[0],books[2]],related:[books[1]]});
assert.equal(candidates('本',[{name:'日本語'}]).related.length,0);
console.log('incoming OK');
import vm from 'node:vm';
import fs from 'node:fs';
import {webcrypto as crypto} from 'node:crypto';
const source=fs.readFileSync(new URL('../cloud/sync.js',import.meta.url),'utf8');
const fragment=source.slice(source.indexOf('const importKey='),source.indexOf('let incoming;'));
function fixture(existing=[],token=true){
  const ids={},writes=[],selected=[];
  const element=id=>ids[id]??={hidden:true,children:[],append(x){this.children.push(x)},replaceChildren(){this.children=[]}};
  const ctx={parseBook,candidates,URLSearchParams,crypto,token,prefix:'mock',element,
    books:existing,catalog:[],history:{replaceState(){}},sessionStorage:{removeItem(){}},
    location:{hash:'#book?title=Book&author=A'},document:{createElement:()=>({})},
    localStorage:{setItem:(k,v)=>selected.push(v)},SELECTED_BOOK_KEY:'selected',photos:[],
    safe:true,busy:false,autoEnabled:false,autoRunning:false,storageOK:true,busyCloud:false,
    saveDraft(){},restoreDraft(){},renderBooks(){},ensureSession:async()=>{},refreshLibrary:async()=>{},
    bookRpc:async(name,p)=>{writes.push([name,p]);ctx.books.push({name:p.book_title,id:p.requested_id});return {status:'created',book_id:p.requested_id}}
  };
  vm.runInNewContext(fragment+';receiveBook().display()',ctx);
  return {buttons:ids.incomingOptions.children,writes,selected,ctx};
}
const old=fixture([{id:'first',name:'📕 Book'}]);
assert.equal(old.buttons.length,1);
await old.buttons[0].onclick();
assert.deepEqual(old.selected,['first']);
assert.equal(old.writes.length,0);
const fresh=fixture();
assert.equal(fresh.writes.length,0);
await fresh.buttons[0].onclick();
assert.equal(fresh.writes.length,1);
assert.equal(fresh.writes[0][0],'reading_register_book');
assert.equal(fresh.writes[0][1].allow_same_title,false);
assert.deepEqual(fresh.selected,[fresh.writes[0][1].requested_id]);
const held=fixture();
held.ctx.photos.push({});
await held.buttons[0].onclick();
assert.equal(held.writes.length,0);
assert.equal(held.selected.length,0);
assert.match(fixture([],false).buttons[0].textContent,/Google/);
console.log('handoff OK');
