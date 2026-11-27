# Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/naikkarier/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/naikkarier/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A make.fun bounty entry that squeezes 8 screenshots (1280x720 RGBA) into the
smallest lossless PNGs it can. The program is a single TypeScript file,
`main.ts`, run as `node main.ts`. It reads each screenshot from
`/input/<id>/image.png` and writes a lossless PNG to
`/output/<id>/image.png`.

## How it squeezes

- Colour reduction first: a palette (colour type 3) when the picture holds at
  most 256 colours, grey (type 0) when every pixel is grey, grey plus alpha
  (type 4) when grey with transparency, RGB (type 2) when opaque, and RGBA
  (type 6) otherwise. Transparent palette entries come first, and a single
  fully transparent colour becomes a tRNS key when that is smaller.
- Palette order is tried two ways, by pixel count and by luminance, because
  the order changes how well the rows filter.
- Every row gets the best of the five PNG filters (None, Sub, Up, Average,
  Paeth), chosen three ways: minimum absolute sum, fewest adjacent equal
  pairs, and a per-row brute force that compresses each filter with zlib and
  keeps the smallest. The brute force uses a 32 KiB dictionary of the bytes
  written just before the row, the way the scale compressor does.
- Every candidate form and filter choice is screened by one zlib run at
  level 6, and the smallest total (zlib stream plus PLTE and tRNS chunks)
  wins. The winner is then written at zlib level 9.
- The output is deterministic: no clock, no randomness, no environment input.
  Two runs write the same bytes. Verified on the practice set: two runs
  produced byte-identical outputs and the same score.

## Requirements

Node 22 or newer, no dependencies, no network. The program uses only the
Node standard library (`node:zlib`, `node:fs`, `node:path`). It creates
`/output/<id>/` for each instance itself.

## Local test (practice set)

Run from this directory with the kit's practice input, then score with the
kit's scorer:

```
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
MAKEFUN_OUTPUT_DIR=/tmp/out MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
  MAKEFUN_SCORES_DIR=/tmp/scores node <kit>/program/scorer/score.ts
```

Practice-set result: score **703,324**, passed 1, answered 8 of 8, all exact
(lossless). Per-instance points: i001 718, i002 706, i003 674, i004 696,
i005 742, i006 674, i007 701, i008 714. Output sizes: i001 12,496, i002 51,852,
i003 106,644, i004 105,605, i005 16,552, i006 183,208, i007 60,935,
i008 24,897 bytes. The house baseline (fixed Paeth, RGBA, zlib 9) scores
420,399 on the same set. Whole-set CPU time is about 12 seconds, inside the
60 second wall budget.

## Licence

MIT. See LICENSE.
