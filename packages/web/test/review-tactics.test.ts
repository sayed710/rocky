import test from 'node:test';
import assert from 'node:assert/strict';
import { Position } from '@chess-platform/core';
import { lineMotif, lineSteps, motifSentence, type Motif } from '../src/app/review-tactics.js';
import { legalTargets } from '../src/app/review-walk.js';

/** Every asserted line is first replayed by core alone, so a typo cannot pass as "no motif". */
function idea(fen:string,line:string){
  const moves=line.split(' ');
  moves.reduce((pos,uci)=>pos.play(uci),Position.fromFen(fen));
  return lineMotif(fen,moves);
}
function expectIdea(fen:string,line:string,motif:Motif,step:number,targets:string[],gain:number){
  const found=idea(fen,line);
  assert.ok(found,'expected '+motif);
  assert.deepEqual([found.motif,found.step,found.targets,found.gain],[motif,step,targets,gain]);
  return found;
}
const plain=(text:string|null)=>text?.replace(/[\u2066\u2069]/g,'');

const START='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const KNIGHT_FORK='r3k3/8/8/1N6/8/8/8/4K3 w - - 0 1';

test('lineSteps replays a line with SAN, positions and the side that moved',()=>{
  const steps=lineSteps(START,['e2e4','e7e5','g1f3']);
  assert.deepEqual(steps.map(s=>[s.uci,s.san,s.byMover]),[['e2e4','e4',true],['e7e5','e5',false],['g1f3','Nf3',true]]);
  assert.equal(steps[2]!.fen,Position.fromFen(START).play('e2e4').play('e7e5').play('g1f3').fen());
});
test('lineSteps keeps six moves by default and honours max',()=>{
  const line=['e2e4','e7e5','g1f3','b8c6','f1b5','a7a6','b5a4'];
  assert.equal(lineSteps(START,line).length,6);
  assert.equal(lineSteps(START,line,7).length,7);
  assert.equal(lineSteps(START,line,0).length,0);
});
test('lineSteps plays by the rules of the variant',()=>{
  // Black's king stands next to White's, which only atomic chess allows.
  const fen='8/8/8/8/8/8/3kK3/8 w - - 0 1';
  assert.equal(lineSteps(fen,['e2e1'],1,'atomic').length,1);
  assert.deepEqual([...legalTargets(fen,'atomic').keys()],['e2']);
});
test('an illegal or unknown move ends the line without throwing',()=>{
  assert.equal(lineSteps(START,['e2e4','e2e4','g1f3']).length,1);
  assert.deepEqual(lineSteps(START,['nonsense']),[]);
  assert.deepEqual(lineSteps('not a fen',['e2e4']),[]);
  assert.equal(lineMotif(START,['e2e5']),null);
  assert.equal(lineMotif('not a fen',['e2e4']),null);
});
test('an empty line and a quiet line have no idea to name',()=>{
  assert.equal(lineMotif(START,[]),null);
  assert.equal(idea(START,'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6'),null);
});
test('checkmate is named wherever the starter delivers it',()=>{
  expectIdea('rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2','d8h4','mate',0,['e1'],0);
});
test('a mate the opponent delivers is not an idea of the starter',()=>{
  assert.equal(idea('rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2','g2g4 d8h4'),null);
});
test('back-rank mate needs the king shut in by its own pawns',()=>{
  expectIdea('6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1','d1d8','back_rank',0,['g8'],0);
  expectIdea('k7/8/1K6/8/8/8/8/7R w - - 0 1','h1h8','mate',0,['a8'],0);
});
test('a mating sacrifice reports no negative gain',()=>{
  expectIdea('3r2k1/4nppp/pq3b2/1p2p3/2r2P2/2P1NR2/PP1Q2BP/3R2K1 w - - 0 25','d2d8 b6d8 d1d8','back_rank',2,['g8'],5);
});
test('a knight fork names the king and the rook it wins',()=>{
  expectIdea(KNIGHT_FORK,'b5c7 e8d7 c7a8','fork',0,['e8','a8'],5);
});
test('a fork works for Black too',()=>{
  expectIdea('5rk1/5ppp/4p3/4N3/8/1Pn5/5PPP/2R3K1 b - - 1 28','c3e2 g1f1 e2c1','fork',0,['g1','c1'],5);
});
test('a fork that needs a preparing sacrifice is found at its own step',()=>{
  expectIdea('6k1/6pp/1p6/p1n5/4q3/1P2pN2/P4PPP/3Q2K1 w - - 0 29','d1d8 g8f7 f3g5 f7g6 g5e4','fork',2,['f7','e4'],6);
});
test('taking a free knight outranks the pawn fork that comes with it',()=>{
  expectIdea('rnb1k1nr/ppppqppp/8/b3N3/1P2P3/P7/2PP1PPP/RNBQKB1R b KQkq b3 0 5','e7e5 d2d4 e5e4 c1e3 a5b6','hanging',0,['e5'],4);
});
test('a forking piece that is simply captured is not a fork',()=>{
  assert.equal(idea('r2k4/8/8/1N6/8/8/8/4K3 w - - 0 1','b5c7 d8c7'),null);
});
test('a double attack the line never cashes in is not claimed',()=>{
  assert.equal(idea(KNIGHT_FORK,'b5c7'),null);
  assert.equal(idea(KNIGHT_FORK,'b5c7 e8d7 e1e2 d7c7'),null);
});
test('a pin that wins the pinned knight is a pin',()=>{
  expectIdea('4k3/1p5p/2n5/8/3P4/8/5PPP/4KB2 w - - 0 1','f1b5 h7h6 d4d5 h6h5 d5c6 b7c6','pin',0,['c6','e8'],2);
});
test('Black pins a rook to the king and wins it',()=>{
  expectIdea('2k2b1r/7p/p2p4/2pB2R1/3pP3/1P1P4/2PK1P2/8 b - - 0 33','f8h6 f2f4 h6g5','pin',0,['g5','d2'],2);
});
test('a pin that only leads to an even trade is not claimed',()=>{
  assert.equal(idea('4k3/8/2n5/8/8/8/8/4KB2 w - - 0 1','f1b5 e8d7 b5c6 d7c6'),null);
});
test('a skewer names the king in front and the rook behind',()=>{
  expectIdea('6K1/8/8/8/8/8/R7/3k3r w - - 0 1','a2a1 d1d2 a1h1','skewer',0,['d1','h1'],5);
});
test('a discovered attack names the piece that opens the line',()=>{
  const m=expectIdea('r1b2rk1/4bppp/p1n5/3q4/Pp6/3B1N2/1B3PPP/R2Q1RK1 w - - 0 18','d3h7 g8h7 d1d5','discovered',0,['d5'],7);
  assert.match(plain(motifSentence(m,false))!,/bishop.*queen.*queen on d5/);
});
test('a discovered check pays through the piece that stepped aside',()=>{
  const m=expectIdea('r4r2/ppp2ppk/5q2/8/8/P2R1P2/1PQ2P1P/2K4R w - - 1 18','d3d6 f6g6 d6g6','discovered',0,['h7'],4);
  assert.equal(plain(motifSentence(m,true)),'هجوم بالكشف: الرخ يتحرك ويفتح خط الوزير نحو الملك على h7.');
});
test('an unprotected piece is hanging',()=>{
  expectIdea('4k3/8/2n5/8/8/8/6B1/4K3 w - - 0 1','g2c6 e8e7','hanging',0,['c6'],3);
});
test('taking something worth more is worth it even when it is defended',()=>{
  const m=expectIdea('4k3/1p6/2n5/3P4/8/8/8/4K3 w - - 0 1','d5c6 b7c6','hanging',0,['c6'],2);
  assert.match(motifSentence(m,false)!,/worth more/);
});
test('an even trade is nothing, also when the recapture is cut off the line',()=>{
  const fen='4k3/1p6/2n5/8/8/8/6B1/4K3 w - - 0 1';
  assert.equal(idea(fen,'g2c6 b7c6'),null);
  assert.equal(idea(fen,'g2c6'),null);
});
test('winning an exchange by numbers is a trade up',()=>{
  expectIdea('4k3/8/5n2/3b4/8/2N5/8/3RK3 w - - 0 1','c3d5 f6d5 d1d5','trade_up',0,['d5'],3);
});
test('a promotion counts only when the new piece is worth something',()=>{
  expectIdea('7k/P7/8/8/8/8/8/5K2 w - - 0 1','a7a8q h8h7','promotion',0,['a8'],8);
  assert.equal(idea('1r5k/P7/8/8/8/8/8/5K2 w - - 0 1','a7a8q b8a8'),null);
});
test('a bare check is not dressed up as an idea',()=>{
  assert.equal(idea('4k3/8/8/8/8/8/8/R3K3 w - - 0 1','a1a8 e8d7'),null);
});
test('en passant is never described as taking the piece on the empty square',()=>{
  assert.equal(idea('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1','e5d6 e8d7'),null);
});
test('sentences name the pieces in both languages and isolate the squares',()=>{
  const m=idea(KNIGHT_FORK,'b5c7 e8d7 c7a8');
  assert.equal(motifSentence(m,false),'The knight attacks the king on \u2066e8\u2069 and the rook on \u2066a8\u2069 at once.');
  assert.equal(plain(motifSentence(m,true)),'شوكة: الحصان يهاجم الملك على e8 والرخ على a8 في الوقت نفسه.');
});
test('every motif has a full sentence in both languages',()=>{
  const all:Motif[]=['mate','fork','pin','skewer','discovered','hanging','trade_up','promotion','back_rank','check'];
  for(const motif of all)for(const ar of [true,false]){
    const text=motifSentence({motif,step:0,targets:['e8','c7'],gain:3,pieces:['q','k','r']},ar)!;
    assert.ok(text.endsWith('.')&&!/undefined|null/.test(text),motif+': '+text);
    assert.equal(/[\u0600-\u06ff]/.test(text),ar);
    assert.doesNotMatch(text.replace(/\u2066[^\u2069]*\u2069/g,''),/[a-h][1-8]|[\u2066\u2069]/);
  }
  assert.equal(motifSentence(null,true),null);
  assert.equal(motifSentence({motif:'fork',step:0,targets:['e8','c7'],gain:3},false),null);
});
