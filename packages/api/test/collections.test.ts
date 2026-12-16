import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { startHarness } from './helpers';
import {dailySeed,edgeMate} from '@chess-platform/core';

test('daily mates enforce date bounds, checkmate, account isolation and one credit per UTC day',async()=>{
  const h=await startHarness();
  try{
    const {token}=await h.makeUser('daily');
    const url='/v1/me/daily-puzzles';
    const today=Math.floor(h.clock.now()/86400000);
    const submit=(day:number,move:string)=>h.json('POST',url,{token,body:{day,move}});
    const mate=(day:number)=>{
      const p=edgeMate(dailySeed(day));
      return p.toUci(p.legalMoves().find(m=>{
        const s=p.play(m).status();return s.over&&s.reason==='checkmate';
      })!);
    };
    assert.equal((await h.json('GET',url)).status,401);
    for(const day of [today+1,today-365]){
      assert.ok([400,422].includes((await submit(day,mate(day))).status));
    }
    assert.equal((await submit(today,'a1a1')).status,400);
    const p=edgeMate(dailySeed(today));
    assert.equal((await submit(today,p.toUci(p.legalMoves().find(m=>!p.play(m).status().over)!))).status,400);
    for(const day of [today-364,today,today])assert.equal((await submit(day,mate(day))).status,200);
    assert.deepEqual((await h.json('GET',url,{token})).body,{today,days:[
      {day:today,onTime:true},{day:today-364,onTime:false},
    ]});
    const other=await h.makeUser('otherdaily');
    assert.deepEqual((await h.json('GET',url,{token:other.token})).body,{today,days:[]});
  }finally{await h.close();}
});

test('line updates can grow beyond a single body and remove entries without reuploading the rest', async()=>{
  const h=await startHarness();
  try{
    const {token}=await h.makeUser('library');
    const url='/v1/me/collections/library';
    const positions=Array(1501).fill('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    for(let revision=0;revision<4;revision++){
      const entry={name:'Line '+revision,cursor:1,positions};
      assert.equal((await h.json('POST',url,{token,body:{revision,items:[entry],removeNames:[]}})).status,200);
    }
    assert.equal((await h.json('POST',url,{token,body:{revision:4,items:[],removeNames:['Line 2']}})).status,200);
    const result=await h.json('GET',url,{token});
    assert.deepEqual(result.body,{revision:5,items:[3,1,0].map(n=>({name:'Line '+n,cursor:1,positions}))});
    const line={name:' Line 3 ',cursor:0,positions:positions.slice(0,1)};
    const change=await h.json('POST',url+'?delta=1',{token,body:{revision:5,items:[line],removeNames:[]}});
    assert.deepEqual(change.body,{revision:6,items:[{...line,name:'Line 3'}]});
    const deleted=await h.json('POST',url,{token,body:{revision:6,items:[],removeNames:[' Line 3 ']}});
    assert.deepEqual(deleted.body,{revision:7,items:[1,0].map(n=>({name:'Line '+n,cursor:1,positions}))});
  }finally{await h.close();}
});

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
    assert.equal((await h.json('POST',url,{token:b.token,body:{revision:0,items:[b.userId]}})).status,200);
    assert.equal((await save(1,['bad'])).status,400);
    assert.equal((await save(1,[])).status,200);
    assert.equal((await save(0,[a.userId])).status,409);
    assert.deepEqual((await h.json('GET',url,{token:a.token})).body,{revision:2,items:[]});
    assert.deepEqual((await h.json('GET',url,{token:b.token})).body,{revision:1,items:[b.userId]});
  }finally{await h.close();}
});
