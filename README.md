# PNG Squeeze — lossless screenshot recompressor (pure-JS build)

Entry for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

For every `/input/<id>/image.png`, `main.ts` writes a pixel-identical but much smaller
PNG to `/output/<id>/image.png`:

1. Decode the source PNG to RGBA.
2. Analyse it (opacity, greyness, exact colour count) and build candidate colour forms:
   palette forms with three palette orderings (frequency, luminance, similarity chain)
   when the image has at most 256 colours, plus the natural channel form
   (grey / grey+alpha / RGB / RGBA / transparency-key variants).
3. For each form, build candidate filtered streams (no filtering, the "pairs"
   heuristic, and brute-force per-row filter selection using dictionary deflate
   trials) and screen them with zlib level 6.
4. Compress the winning stream with a cost-optimal deflate implemented in this
   file (hash-chain match scan, dynamic-programming parse against Huffman bit
   costs, length-limited Huffman codes with optional block splitting), take the
   smaller of that and zlib level 9, and assemble the PNG
   (IHDR/PLTE/tRNS/IDAT/IEND only).
5. Verify the output decodes pixel-identical to the source; on any mismatch or
   error, fall back to the zlib stream, then to an exact copy of the input.

Everything is a deterministic function of the input bytes: no clocks, no
randomness, no environment reads. Only Node.js built-ins are used.
