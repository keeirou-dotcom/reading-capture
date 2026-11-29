import {test} from 'node:test';
import assert from 'node:assert/strict';
import {walltalkApi} from './walltalk-api.mjs';
const id='a'.repeat(64),path=id+'.jpg';
function mock(answers){
 const calls=[];
 return {calls,api:walltalkApi(async(url,init)=>{
  calls.push({url,method:init.method,data:JSON.parse(init.body)});
  const answer=answers.shift();if(answer instanceof Error)throw answer;
  return {json:async()=>answer};
 })};
}
test('completion does not itself delete storage',async()=>{const h=mock([{completed:1}]);assert.deepEqual(await h.api.complete([id]),{completed:1});assert.equal(h.calls.length,1);assert.deepEqual(h.calls[0].data,{ids:[id]});});
test('invalid or duplicate selection never calls server',async()=>{const h=mock([]);for(const ids of [[],['bad'],[id,id]])await assert.rejects(h.api.complete(ids));assert.equal(h.calls.length,0);});
test('empty queue does not delete',async()=>{const h=mock([[]]);assert.deepEqual(await h.api.retryDeletion(),{requested:0,absent:0,more:false});assert.equal(h.calls.length,1);});
test('only server queued paths reach scoped storage endpoint',async()=>{const h=mock([[path],null,{absent:1}]);assert.deepEqual(await h.api.retryDeletion(),{requested:1,absent:1,more:false});assert.deepEqual(h.calls[1],{url:'/storage/v1/object/reading-captures',method:'DELETE',data:{prefixes:[path]}});assert.deepEqual(h.calls[2].data,{paths:[path]});});
test('invalid path fails closed',async()=>{const h=mock([['../other.jpg']]);await assert.rejects(h.api.retryDeletion());assert.equal(h.calls.length,1);});
test('network failure leaves confirmation uncalled',async()=>{const h=mock([[path],Error('offline')]);await assert.rejects(h.api.retryDeletion());assert.equal(h.calls.length,2);});
test('partial deletion reports remaining work',async()=>{const h=mock([[path],null,{absent:0}]);assert.equal((await h.api.retryDeletion()).more,true);});
test('usage only requests reading totals',async()=>{const h=mock([{objects:2,bytes:300}]);assert.deepEqual(await h.api.usage(),{objects:2,bytes:300});assert.equal(h.calls[0].url,'/rest/v1/rpc/reading_storage_usage');});
