// Sliding-window support for songs longer than a model reads: the beat
// positional embeddings cap at the model's maxBeats (1280), so a long song is
// charted a window at a time, each window a self-contained stretch of the song
// with its beats shifted to start at 0. Every window offset is a multiple of
// 4 so a window's beats keep their bar phase (bar_phase_embedding indexes
// beat % 4). Pure JS, no Node APIs: shared with the browser engine.
//
// A schedule's windows tile the song: window w covers [offset, winEnd), its
// committed chunk is [cutPrev, cutNext) and the beats it charts fresh are
// [newStart, winEnd). The lookahead (the section model and the autoregressive
// decoder write an EOS / place markers with knowledge of what follows) is
// generated but not committed; the next window re-charts it. The overlap is
// committed context the next window re-reads, so a seam is never cold.
//
//   windowSize=1024, overlap=512, lookahead=0 (beat diffusion):
//     [0,1024) -> [0,1024), [512,1536) -> [1024,1536), [1024,N) -> [1536,N)
//   windowSize=1024, overlap=256, lookahead=256 (section model, S3):
//     [0,1024) -> [0,768), [512,1536) -> [768,1280), [1024,2048) -> [1280,1792), ...
//   windowSize=1024, overlap=128, lookahead=128 (autoregressive):
//     [0,1024) -> [0,896), [768,1792) -> [896,1664), ...

export const MAX_LONG_SONG_BEATS = 16384;
export const BEATS_PER_BAR = 4;

// The largest multiple of 4 at or below x (never negative).
export function barAlignDown(x) {
  const n = Math.floor(Number(x) || 0);
  return Math.max(0, n - (n % BEATS_PER_BAR));
}

// The window parameters a long song of `totalBeats` beats uses: W, overlap
// and lookahead, kept bar-aligned and scaled down when the model's own cap is
// smaller than the defaults. lookahead must leave room for progress:
// W > lookahead + overlap.
export function windowParams(totalBeats, { windowSize, overlap, lookahead }, modelMaxBeats) {
  const cap = Math.max(BEATS_PER_BAR, barAlignDown(Math.min(Number(modelMaxBeats) || 1280, MAX_LONG_SONG_BEATS)));
  const W = Math.max(BEATS_PER_BAR, barAlignDown(Math.min(Number(windowSize) || cap, cap)));
  let overlapN = barAlignDown(Number(overlap) || 0);
  let lookaheadN = barAlignDown(Number(lookahead) || 0);
  if (overlapN > W / 2) overlapN = barAlignDown(W / 2);
  if (lookaheadN + overlapN >= W) lookaheadN = Math.max(0, barAlignDown((W - overlapN) / 2));
  if (lookaheadN + overlapN >= W) overlapN = Math.max(0, W - lookaheadN - BEATS_PER_BAR);
  void totalBeats;
  return { windowSize: W, overlap: overlapN, lookahead: lookaheadN };
}

// The bar-aligned window schedule of a song of `totalBeats` beats (see the
// header). A song that fits one window gets exactly one window, isFinal, with
// cutNext = totalBeats.
export function windowSchedule(totalBeats, { windowSize, overlap = 0, lookahead = 0 } = {}) {
  const N = Math.max(1, Math.trunc(Number(totalBeats) || 0));
  let W = Math.max(BEATS_PER_BAR, barAlignDown(Number(windowSize) || N));
  let ov = barAlignDown(Number(overlap) || 0);
  let la = barAlignDown(Number(lookahead) || 0);
  if (W >= N && !la) {
    return [{ offset: 0, winEnd: N, cutPrev: 0, cutNext: N, newStart: 0, winLen: N, isFinal: true }];
  }
  if (ov > W / 2) ov = barAlignDown(W / 2);
  if (la + ov >= W) la = Math.max(0, barAlignDown((W - ov) / 2));
  if (la + ov >= W) ov = Math.max(0, W - la - BEATS_PER_BAR);
  const windows = [];
  let offset = 0;
  let cutPrev = 0;
  for (;;) {
    const winEnd = Math.min(offset + W, N);
    const isFinal = winEnd >= N;
    const cutNext = isFinal ? N : barAlignDown(winEnd - la);
    const newStart = windows.length ? offset + ov : 0;
    windows.push({ offset, winEnd, cutPrev, cutNext, newStart, winLen: winEnd - offset, isFinal });
    if (isFinal || cutNext >= N) break;
    cutPrev = cutNext;
    offset = Math.max(offset + BEATS_PER_BAR, barAlignDown(cutNext - ov));
    if (offset >= N) break;
  }
  const last = windows[windows.length - 1];
  if (!last.isFinal) {
    last.cutNext = N;
    last.isFinal = true;
    last.winEnd = Math.max(last.winEnd, N);
    last.winLen = last.winEnd - last.offset;
  }
  return windows;
}

// A song-wide beat_mel [nBeats, channels, 80, 32] sliced to the beats
// [offset, offset + len): a view, no copy (the tensor feeds accept views).
export function sliceBeatMel(beatMel, channels, offset, len) {
  const per = Number(channels) * 80 * 32;
  return beatMel.subarray(offset * per, (offset + len) * per);
}

// The song's bar starts inside [offset, winEnd), shifted to the window's own
// beats (barStarts holds global beat indices, 0 included implicitly).
export function shiftBarStarts(barStarts, offset, winLen) {
  const out = [];
  for (const b of barStarts || []) {
    const local = Math.trunc(Number(b)) - offset;
    if (local > 0 && local < winLen) out.push(local);
  }
  return out;
}

// One centered bar-aligned window around a beat hole [holeStart, holeEnd) of a
// song of totalBeats beats, with at least `context` beats of chart on each
// side when the song has them: what Regenerate (inpaint) runs for a long song.
// The window always holds the whole hole, also when the hole starts mid-bar
// or ends on a song's last beat that isn't a bar's. Throws when the hole,
// from the start of its first bar, is wider than the window.
export function centeredWindow(holeStart, holeEnd, totalBeats, windowSize, { context = 128 } = {}) {
  const N = Math.max(1, Math.trunc(Number(totalBeats) || 0));
  const start = Math.max(0, Math.trunc(Number(holeStart) || 0));
  const end = Math.min(N, Math.trunc(Number(holeEnd) || 0));
  let W = Math.max(BEATS_PER_BAR, barAlignDown(Number(windowSize) || N));
  if (W > N) W = Math.max(BEATS_PER_BAR, barAlignDown(N));
  const barStart = barAlignDown(start);
  if (end - barStart > W) {
    throw new Error(`Regenerate can't refill ${end - barStart} beats at once: the widest span it can take is ${W} beats.`);
  }
  const pad = Math.min(Math.max(0, barAlignDown(context)), Math.floor((W - (end - barStart)) / 2));
  // The bar-aligned offsets whose window holds the hole: from the first bar
  // at or after end - W up to the hole's own first bar.
  const lowest = Math.max(0, end - W);
  const first = lowest + ((BEATS_PER_BAR - (lowest % BEATS_PER_BAR)) % BEATS_PER_BAR);
  const centered = barAlignDown(Math.max(0, Math.min(barStart - pad, N - W)));
  const offset = Math.min(barStart, Math.max(first, centered));
  return { offset, winLen: Math.min(W, N - offset) };
}

// Groups sorted, disjoint holes [start, end) into spans that fit one centered
// window each (holes that fit together share a window). Each group keeps the
// holes' original indices.
export function groupHoles(holes, totalBeats, windowSize, { context = 128 } = {}) {
  const list = (Array.isArray(holes) ? holes : [])
    .map((h, i) => ({ start: Math.max(0, Math.trunc(Number(h && h[0]) || 0)), end: Math.trunc(Number(h && h[1]) || 0), i }))
    .filter((h) => h.end > h.start)
    .sort((a, b) => a.start - b.start);
  const groups = [];
  const pad = 2 * Math.max(0, Number(context) || 0);
  for (const hole of list) {
    const last = groups[groups.length - 1];
    // The whole group, from its first hole, has to fit one window with context
    // on both sides. Measuring from the previous hole's end groups spans that
    // are wider than the window and then fail inside it.
    if (last && (hole.end - last.spanStart) + pad <= windowSize) {
      last.holes.push(hole);
      last.spanEnd = Math.max(last.spanEnd, hole.end);
    } else {
      groups.push({ holes: [hole], spanStart: hole.start, spanEnd: hole.end });
    }
    void totalBeats;
  }
  return groups;
}
