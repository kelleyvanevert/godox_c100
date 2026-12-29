// The dithering methods of the Pixelate your pictures block. The camera has
// one (the 4x4 Bayer table of firmware.js ditherTable: it has to keep up with
// video); a browser has the time for others. A method with blocks() is handed
// to sim.js render in place of the camera's lookBlocks.
//
// All of them keep to the camera's tones: a ramp's shade k stands for the luma
// in the middle of its part of 0..255, and the swing of a pattern's offsets is
// the Bayer table's (a shade's width for a ramp, else 64).
import { ditherTable } from "./firmware.js?v=202612291534";
import { blockValues, lookBlocks, lutAt } from "./sim.js?v=202612291534";

const swingOf = (p) => (p.ramp ? 256 / p.match.length : 64);

// ---- blue noise ----
//
// The camera's dither with another pattern: where Bayer's thresholds are in a
// strict order that shows as a crosshatch, these are spread as evenly as can be
// without any order, which shows as a fine grain. The pattern is 64x64 (it
// repeats, seamlessly), made with Ulichney's void-and-cluster method: start
// with a few points, spread out by moving the one in the tightest cluster to
// the largest void until that changes nothing; then number them, taking the
// tightest away one by one, and number the rest of the cells in the order of
// the largest void left. How tight or void a cell is: the points around it,
// through a Gaussian (wrapping around the edges).
const BLUE = 64;

function blueRanks() {
  const n = BLUE * BLUE;
  const R = 6;
  const gauss = [];
  for (let dy = -R; dy <= R; dy++)
    for (let dx = -R; dx <= R; dx++) gauss.push([dx, dy, Math.exp(-(dx * dx + dy * dy) / (2 * 1.5 ** 2))]);
  const on = new Uint8Array(n);
  const energy = new Float64Array(n);
  const put = (i, v) => {
    on[i] = v;
    const x = i % BLUE;
    const y = (i / BLUE) | 0;
    for (const [dx, dy, g] of gauss)
      energy[((y + dy + BLUE) % BLUE) * BLUE + ((x + dx + BLUE) % BLUE)] += v ? g : -g;
  };
  // the tightest cluster (of the points) or the largest void (of the rest)
  const find = (v) => {
    let at = -1;
    for (let i = 0; i < n; i++) if (on[i] === v && (at < 0 || (v ? energy[i] > energy[at] : energy[i] < energy[at]))) at = i;
    return at;
  };
  // the same pattern every time (and in every worker): a fixed seed
  let seed = 0xc100;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  let points = 0;
  while (points < n / 10) {
    const i = Math.floor(rand() * n);
    if (!on[i]) put(i, 1), points++;
  }
  for (;;) {
    const tight = find(1);
    put(tight, 0);
    const empty = find(0);
    put(empty, 1);
    if (empty === tight) break;
  }
  const ranks = new Uint16Array(n);
  const start = on.slice();
  for (let r = points - 1; r >= 0; r--) {
    const tight = find(1);
    put(tight, 0);
    ranks[tight] = r;
  }
  for (let i = 0; i < n; i++) if (start[i]) put(i, 1);
  for (let r = points; r < n; r++) {
    const empty = find(0);
    put(empty, 1);
    ranks[empty] = r;
  }
  return ranks;
}

let ranks = null;

function blueBlocks(frame, Y, UV, p, lut) {
  ranks ??= blueRanks();
  const swing = swingOf(p);
  const table = Int32Array.from(ranks, (r) => Math.round(((r + 0.5) / ranks.length - 0.5) * swing));
  return lookBlocks(Y, UV, frame.width, frame.height, p, lut, table, BLUE);
}

// ---- Floyd-Steinberg ----
//
// No pattern: block by block, left to right and top to bottom, the nearest
// colour is taken, and what that's off by is handed on to the blocks still to
// come (7/16 to the right, 3/16, 5/16 and 1/16 to the three below), so it evens
// out over a few of them. For a ramp that's the luma; else the Y, U and V
// against the look's match colours, so colours mix as well as shades (the
// camera only dithers the luma). What a block asks for is kept within what the
// colours can give (0..255, or a ramp's first to last shade), so a part of the
// picture that's out of reach doesn't smear into the next.
function floydBlocks(frame, Y, UV, p, lut) {
  const { width: w, height: h } = frame;
  const { k, bw, bh, ys, us, vs } = blockValues(Y, UV, w, h, p);
  const n = p.match.length;
  const shade = 256 / n;
  const [lo, hi] = p.ramp ? [shade / 2, 256 - shade / 2] : [0, 255];
  const within = (x, a = 0, b = 255) => Math.max(a, Math.min(b, x));
  const out = new Uint8Array((w >> 1) * (h >> 1));
  // what's handed on to this row and the next: y, u, v per block, with a spare
  // block at both ends
  let row = new Float64Array((bw + 2) * 3);
  let below = new Float64Array((bw + 2) * 3);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const i = by * bw + bx;
      const e = (bx + 1) * 3;
      const y = within(ys[i] + row[e], lo, hi);
      const u = within(us[i] + row[e + 1]);
      const v = within(vs[i] + row[e + 2]);
      let idx, off;
      if (p.ramp) {
        idx = Math.min(n - 1, Math.floor(y / shade));
        off = [y - (idx + 0.5) * shade, 0, 0];
      } else {
        idx = lutAt(lut, Math.round(y), Math.round(u), Math.round(v));
        const c = p.match[idx];
        off = [y - c[0], u - c[1], v - c[2]];
      }
      for (let c = 0; c < 3; c++) {
        row[e + 3 + c] += (off[c] * 7) / 16;
        below[e - 3 + c] += (off[c] * 3) / 16;
        below[e + c] += (off[c] * 5) / 16;
        below[e + 3 + c] += off[c] / 16;
      }
      for (let dy = 0; dy < k; dy++)
        for (let dx = 0; dx < k; dx++) out[(k * by + dy) * (w >> 1) + k * bx + dx] = idx;
    }
    [row, below] = [below, row];
    below.fill(0);
  }
  return out;
}

// ---- Teddy-Beau ----
//
// diid's "ignorant dithering algorithm" (https://www.cada.art/columns/untitled,
// the source of https://untitled.cada.art is CC0), which is two things:
//
//  - a clustered 8x8 threshold pattern of 18 levels, most of them around the
//    middle, in place of Bayer's even spread;
//  - exposure fusion: the picture is dithered a number of times, from a few
//    exposures of its grey and from greys that lean on its red, green or blue,
//    and every pixel is taken from the version with the most contrast around
//    it (a 9x9 Laplacian of Gaussian of the dithered result).
//
// The original gives two colours. Here it runs in the camera's pipeline, so it
// takes any look: the pattern becomes the luma offsets the Bayer table would
// give, at the same swing, and the contrast is measured on the luma of the
// colours a version painted. The look's own contrast and brightness stand in
// for the original's stretch of every version to the full range, and the
// camera's luma for its grey. The original also weighs the contrast by how
// well exposed a pixel came out (a Gaussian around mid-grey): next to nothing
// between its black and white (0.044 against 0.046), but with a look's shades
// in between it would take the grey ones everywhere, so that's left out.

// As the original reads it: PATTERN[x % 8][y % 8].
const PATTERN = [
  [1, 13, 7, 16, 3, 13, 7, 18],
  [10, 8, 11, 9, 10, 8, 11, 9],
  [6, 14, 5, 12, 6, 14, 5, 12],
  [11, 9, 10, 8, 11, 9, 10, 8],
  [4, 13, 7, 17, 2, 13, 7, 15],
  [10, 8, 11, 9, 10, 8, 11, 9],
  [6, 14, 5, 12, 6, 14, 5, 12],
  [11, 9, 10, 8, 11, 9, 10, 8],
];
const LEVELS = 18;

// Laplacian of Gaussian, the centre turned down so a pixel counts for more
// against its surroundings.
const LOG = [
  [0, 1, 1, 2, 2, 2, 1, 1, 0],
  [1, 2, 4, 5, 5, 5, 4, 2, 1],
  [1, 4, 5, 3, 0, 3, 5, 4, 1],
  [2, 5, 3, -12, -24, -12, 3, 5, 2],
  [2, 5, 0, -24, -10, -24, 0, 5, 2],
  [2, 5, 3, -12, -24, -12, 3, 5, 2],
  [1, 4, 5, 3, 0, 3, 5, 4, 1],
  [1, 2, 4, 5, 5, 5, 4, 2, 1],
  [0, 1, 1, 2, 2, 2, 1, 1, 0],
];
const TAPS = LOG.flatMap((row, j) => row.map((k, i) => [i - 4, j - 4, k])).filter((t) => t[2]);

const EXPOSURES = [0.1, -0.1];
// How much a grey that leans on one channel takes of each of the other two.
const LEANS = [0.1, 0.3];

// The pattern as luma offsets, row by row: level 1 lifts a block the most.
function teddyTable(p) {
  const swing = swingOf(p);
  const table = new Int32Array(64);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) table[y * 8 + x] = Math.round((0.5 - (PATTERN[x][y] - 0.5) / LEVELS) * swing);
  return table;
}

// ---- Bayer x Teddy-Beau ----
//
// Teddy-Beau is made for prints, and can be a lot on a colour picture: its
// pattern clumps, and its versions differ so much that neighbouring blocks get
// far apart colours. So one dial from the camera's dither (at 0, to the pixel)
// to Teddy-Beau (at 1), turning both of its halves at once:
//
//  - the pattern: the cells in the order of the mix of the two patterns'
//    offsets, given the same mix of the two's offsets in order. (Plainly mixing
//    the offsets would pull them all to the middle, and so dither less.)
//  - the fusion: every version's luma only goes that far from the camera's, so
//    the versions differ less, and less is to be won by taking another.
function mixedTable(p, t) {
  const bayer = Array.from({ length: 64 }, (_, i) => ditherTable(p)[((i >> 3) & 3) * 4 + (i & 3)]);
  const teddy = teddyTable(p);
  const mixed = (a, b) => (1 - t) * a + t * b;
  const cells = [...teddy.keys()].sort((a, b) => mixed(bayer[a], teddy[a]) - mixed(bayer[b], teddy[b]) || a - b);
  const inOrder = (table) => [...table].sort((a, b) => a - b);
  const [bs, ts] = [inOrder(bayer), inOrder(teddy)];
  const table = new Int32Array(64);
  cells.forEach((cell, rank) => (table[cell] = Math.round(mixed(bs[rank], ts[rank]))));
  return table;
}

// The contrast around every block of a dithered version (v: its lumas, bw x
// bh). Beyond the edges counts as black. (Away from the edges without the
// checks for them: this is most of the work, and a picture at its own size has
// millions of blocks.)
function score(v, bw, bh) {
  const out = new Int32Array(bw * bh);
  const n = TAPS.length;
  const weights = Int32Array.from(TAPS, (t) => t[2]);
  const steps = Int32Array.from(TAPS, (t) => t[1] * bw + t[0]);
  for (let y = 0; y < bh; y++) {
    const inside = y >= 4 && y < bh - 4;
    for (let x = 0; x < bw; x++) {
      const i = y * bw + x;
      let sum = 0;
      if (inside && x >= 4 && x < bw - 4) for (let t = 0; t < n; t++) sum += weights[t] * v[i + steps[t]];
      else
        for (const [dx, dy, k] of TAPS) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && xx < bw && yy >= 0 && yy < bh) sum += k * v[yy * bw + xx];
        }
      out[i] = Math.abs(sum);
    }
  }
  return out;
}

// t: how much Teddy-Beau (1), how much the camera's Bayer (0).
const teddyBlocks = (t) => (frame, Y, UV, p, lut) => {
  const { width: w, height: h, data } = frame;
  const s = p.pixel ?? 2;
  const k = s >> 1;
  const bw = Math.floor(w / s);
  const bh = Math.floor(h / s);
  const hw = w >> 1;
  const table = t === 1 ? teddyTable(p) : mixedTable(p, t);
  const dithered = (luma) => lookBlocks(luma, UV, w, h, p, lut, table, 8);
  const toward = (luma) => (t === 1 ? luma : luma.map((v, i) => Y[i] + t * (v - Y[i])));
  // the lumas a version painted, per block
  const lumas = (blocks) => {
    const v = new Uint8Array(bw * bh);
    for (let by = 0; by < bh; by++)
      for (let bx = 0; bx < bw; bx++) v[by * bw + bx] = p.paint[blocks[k * by * hw + k * bx]][0];
    return v;
  };
  const exposed = (e) => Y.map((y) => Math.min(255, y + y * e));
  const leaning = (c, d) => {
    const mix = [d, d, d];
    mix[c] = 1 - 2 * d;
    const luma = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) luma[i] = mix[0] * data[i * 4] + mix[1] * data[i * 4 + 1] + mix[2] * data[i * 4 + 2];
    return luma;
  };

  // One version at a time, so only two are ever in memory: the picture so far
  // takes a block from the next version wherever that one scores at least as
  // high (the picture so far is scored again as it is now).
  const versions = [
    ...LEANS.flatMap((d) => [0, 1, 2].map((c) => () => toward(leaning(c, d)))),
    ...EXPOSURES.map((e) => () => toward(exposed(e))),
  ];
  const gold = dithered(Y);
  let goldV = lumas(gold);
  for (const version of versions) {
    const next = dithered(version());
    const nextV = lumas(next);
    const a = score(goldV, bw, bh);
    const b = score(nextV, bw, bh);
    for (let by = 0; by < bh; by++)
      for (let bx = 0; bx < bw; bx++) {
        if (b[by * bw + bx] < a[by * bw + bx]) continue;
        for (let dy = 0; dy < k; dy++)
          for (let dx = 0; dx < k; dx++) {
            const i = (k * by + dy) * hw + k * bx + dx;
            gold[i] = next[i];
          }
      }
    goldV = lumas(gold);
  }
  return gold;
};

// The first is the camera's own (no blocks: sim.js render does it).
export const DITHERS = [
  { id: "camera", name: "Bayer, as the camera" },
  { id: "blue", name: "Blue noise", blocks: blueBlocks },
  { id: "floyd", name: "Floyd\u2013Steinberg", blocks: floydBlocks },
  { id: "teddy", name: "Teddy-Beau", blocks: teddyBlocks(1) },
  { id: "bayer-teddy", name: "Bayer \u00d7 Teddy-Beau", blocks: teddyBlocks(0.5) },
];

export const ditherBlocks = (id) => DITHERS.find((d) => d.id === id)?.blocks;

// For checking the dial's ends (0: the camera's, 1: Teddy-Beau).
export const teddyAt = teddyBlocks;
