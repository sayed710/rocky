# 193. Stockfish 19

Date: 2026-12-26

## Status

Accepted

Moves the pin of [ADR-0121](0121-deterministic-engine-install-in-ci.md) from release `sf_16` to
`sf_19`. How the engine is fetched, checked and shipped stays as decided there.

## Context

The computer opponent's levels and the game review were tuned on Stockfish 19 during local trials,
while CI and the images still pinned 16. Three things differ between the two releases beyond
strength.

1. **The artefact.** `sf_19` ships one `universal` build per architecture. It picks the processor's
   instructions when it starts, so there is no baseline, `-modern` or `-avx2` build to choose from.
   The archive is gzipped.
2. **Impossible positions.** Stockfish 16 searched them. Stockfish 19 prints `CRITICAL ERROR` and
   ends its process. The pool counts that as an engine failure, retries it on a second worker, and
   opens its breaker after five. A few requests for one bad position would have stopped analysis for
   everybody.
3. **Memory.** The network is larger. One process holds about 263 MB, with a peak of 325 MB while it
   starts. Processes in one container share about 190 to 210 MB of that, so each further one adds about 52 MB.

## Decision

- Pin `sf_19`, asset `stockfish-linux-x86-64-universal.tar.gz`, in CI, both images and the ADR-0121
  table. The parity guard learns the new file name.
- Refuse in `StructuralFenValidator` what Stockfish 19 refuses: a board that is not eight ranks of
  eight, pawns on the first or last rank, a wrong number of kings, more pieces than promotions
  allow, a castling field it cannot read, an en-passant square on the wrong rank, and move counters
  out of range. Every request to an engine passes that validator, so no caller needs its own check.
  It applies to `standard` and `chess960` only; the other variants go to Fairy-Stockfish. The API's
  validator still refuses positions where the side that just moved is in check.
- Raise the chart's memory limit for the API and the gateway from 512Mi to 1Gi, and the request from
  128Mi to 256Mi, which is what the trust worker already has.
- Keep the images amd64-only. `sf_19` does publish a Linux arm64 build, so this is now a choice: one
  artefact, one digest, and published images that have always been amd64.

## Consequences

- Each engine image grows by about 65 MB: the binary is 103 MB, up from 38.6 MB.
- The API answers `422` to a position with too many pieces, where it used to return an evaluation.
  The analysis page tells the user to check the number of pieces and pawns.
- Saved analyses are keyed by the engine's identity, so nothing computed by Stockfish 16 is served
  as Stockfish 19's.
- An installation that sets its own memory limits must raise them before it takes these images.
