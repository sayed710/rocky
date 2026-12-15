import test from 'node:test';
import assert from 'node:assert/strict';
import { edgeMate, parseLine } from '../src/app/practice.js';
test('generated edge mates are legal and solvable for both sides in every orientation',()=>{
  for(let seed=0;seed<1500;seed+=3){
    const pos=edgeMate(seed);
    assert.ok(!pos.status().over);
    assert.ok(pos.legalMoves().some(move=>{
      const end=pos.play(move).status();
      return end.over && end.reason==='checkmate';
    }),pos.fen());
  }
});
test('mainline importer handles comments and rejects an illegal move',()=>{
  assert.equal(parseLine('[Event "Practice"] 1.e4 {centre} e5 2. Nf3 Nc6 *').length,5);
  assert.throws(()=>parseLine('1. e5'));
  assert.equal(parseLine('1. e4 (1. d4 d5 (1... Nf6)) e5 2.Nf3')[3]?.fen(),parseLine('e4 e5 Nf3')[3]?.fen());
  assert.throws(()=>parseLine('e4 (d4'));
  assert.throws(()=>parseLine('e4 )'));
});
