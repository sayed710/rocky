// Usage from repo root after building chess-core: node scripts/build-training-library.mjs path/to/lichess_db_puzzle.csv
// Read a prefix of the official CC0 export. Keep only the position after the setup move,
// the solution, the puzzle identifier, rating and themes. No player data or game URLs.
import { createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Position } from '../packages/chess-core/dist/index.js';

const seen = new Set();
const bands = [[],[],[],[]];
const cap = 5000;
for await (const row of createInterface({ input:createReadStream(process.argv[2]) })) {
  const [id,fen,moves,rawRating,,popularity,plays,tags] = row.split(',');
  if (!id || !/^[A-Za-z0-9]{5}$/.test(id) || +plays < 50 || +popularity < 70) continue;
  const rating = Number(rawRating);
  if (!Number.isInteger(rating) || rating <= 0) continue;
  const group = bands[rating < 1100 ? 0 : rating < 1500 ? 1 : rating < 1900 ? 2 : 3];
  if (group.length === cap) continue;
  const [setup,...solution] = moves.split(' ');
  if (solution.length%2 !== 1 || solution.length > 11) continue;
  const position = Position.fromFen(fen).play(setup);
  const board = position.fen().split(' ').slice(0,4).join(' ');
  if (seen.has(board) || seen.has(id)) continue;
  let current = position;
  for (const uci of solution) {
    if (current.status().over) throw Error('Premature end: '+id);
    current = current.play(uci);
  }
  if (tags.split(' ').includes('mate') && current.status().reason !== 'checkmate') throw Error('Mate mismatch: '+id);
  seen.add(board); seen.add(id);
  group.push([id,position.fen(),solution,rating,tags]);
  if (bands.every(b=>b.length===cap)) break;
}
console.log('Puzzles by rating',bands.map(b=>b.length));
if (bands.some(b=>b.length!==cap)) throw Error('Need more CSV rows');
writeFileSync('packages/web/public/training-v1.json','[\n'+bands.flat().map(row=>JSON.stringify(row)).join(',\n')+'\n]\n');
