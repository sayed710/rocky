# Morphy training library

The 20,000 puzzle positions, solution lines, ratings and tags in
`packages/web/public/training-v1.json` derive from the [Lichess puzzle database](https://database.lichess.org/#puzzles)
under CC0. The four groups contain 5,000 puzzles each (under 1100, 1100–1499,
1500–1899 and 1900+). These are puzzle ratings at export time. Themes overlap.

To refresh, download and decompress the CSV, build the chess-core workspace
and run `node scripts/build-training-library.mjs path/to/lichess_db_puzzle.csv`
from the repository root. The builder takes the first qualifying distinct
positions in each group, applies the setup move, then checks the remaining
moves and mate tags. A newer export can yield different puzzles. Preserve
the IDs when updating so browser progress continues to match.

Each entry holds the puzzle ID, FEN for the player to move, UCI solution,
rating and space-separated tags. Browser storage tracks completed puzzles,
mistakes and lesson progress. The server reads the same file to hand out rated
puzzles (ADR-0183). Solutions are public practice material: a puzzle rating is
only for its player, and must not rank players against each other.
