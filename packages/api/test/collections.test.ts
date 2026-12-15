import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { startHarness } from './helpers';

test('collections are private, conditional and do not resurrect deleted favorites', async()=>{
  const h=await startHarness();
  try{
    const a=await h.makeUser('saver'),b=await h.makeUser('other');
    const url='/v1/me/collections/stars';
    const save=(revision:number,items:unknown[])=>h.json('POST',url,{token:a.token,body:{revision,items}});
    assert.equal((await h.json('GET',url)).status,401);
    const results=await Promise.all([save(0,[a.userId]),save(0,[b.userId])]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
    assert.deepEqual((await h.json('GET',url,{token:b.token})).body,{revision:0,items:[]});
    assert.equal((await save(1,['bad'])).status,400);
    assert.equal((await save(1,[])).status,200);
    assert.equal((await save(0,[a.userId])).status,409);
    assert.deepEqual((await h.json('GET',url,{token:a.token})).body,{revision:2,items:[]});
  }finally{await h.close();}
});
