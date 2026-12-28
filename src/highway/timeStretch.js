// Plays audio slower (or faster) without changing its pitch, for listening to
// a part closely. WSOLA, the method SoundTouch's TDStretch uses: the output is
// built from short overlapping pieces of the input, each taken from where it
// best continues the previous one (found by cross-correlation within a small
// window), crossfaded, while the input is read at `tempo` times the output's
// pace.
//
// Sources and results share GameEngine's stream shape: open at a sample, then
// `render(count)` returns the next `count` samples as { left, right }.

const SEQUENCE_SECONDS = 0.07;
const OVERLAP_SECONDS = 0.012;
const SEEK_SECONDS = 0.018;
// About 15 seconds of output.
const PIECES_KEPT = 256;

// The loaded song as a stream (both channels the same for a mono file).
export function bufferStream(buffer) {
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  return {
    key: "buffer",
    rate: buffer.sampleRate,
    open(start) {
      let at = Math.max(0, Math.min(buffer.length, start));
      return {
        total: buffer.length,
        render(count) {
          const outL = new Float32Array(count);
          const outR = new Float32Array(count);
          const end = Math.min(buffer.length, at + count);
          outL.set(left.subarray(at, end));
          outR.set(right.subarray(at, end));
          at = end;
          return { left: outL, right: outR };
        },
      };
    },
  };
}

// How far ahead of where it should be the stretched sound runs, in input
// samples: within a piece the input plays at full speed, so on average it is
// half a piece's slack ahead, plus half the search window. Open the input
// this much earlier to hear it in time with the notes.
export function stretchLead(tempo, rate) {
  const seq = Math.max(64, Math.round(rate * SEQUENCE_SECONDS));
  const overlap = Math.max(16, Math.round(rate * OVERLAP_SECONDS));
  const seek = Math.max(8, Math.round(rate * SEEK_SECONDS));
  return Math.round(((seq - overlap) * (1 - tempo)) / 2 + seek / 2);
}

// `opened` (a source already opened at sample `start`, running to `total`)
// heard at `tempo` (0.5 is half speed). Returns how many output samples there
// are, a render of them, and `heardAt(sample)`: the output sample an input
// sample is first heard at, or null while that isn't made yet. Pieces make it
// wander around sample / tempo.
export function stretchOpened(opened, start, tempo, rate) {
  const seq = Math.max(64, Math.round(rate * SEQUENCE_SECONDS));
  const overlap = Math.max(16, Math.round(rate * OVERLAP_SECONDS));
  const seek = Math.max(8, Math.round(rate * SEEK_SECONDS));
  const step = seq - overlap;
  const nominalSkip = tempo * step;
  const window = seek + seq;

  let left = new Float32Array(window * 4);
  let right = new Float32Array(window * 4);
  let filled = 0;
  let sourceLeft = Math.max(0, opened.total - start);
  const pull = (need) => {
    if (filled >= need) return;
    if (need > left.length) {
      const grow = (array) => {
        const next = new Float32Array(need * 2);
        next.set(array.subarray(0, filled));
        return next;
      };
      left = grow(left);
      right = grow(right);
    }
    const want = need - filled;
    const take = Math.min(want, sourceLeft);
    if (take > 0) {
      const got = opened.render(take);
      left.set(got.left, filled);
      right.set(got.right, filled);
      sourceLeft -= take;
    }
    // Past the end: silence.
    if (take < want) {
      left.fill(0, filled + take, need);
      right.fill(0, filled + take, need);
    }
    filled = need;
  };
  const drop = (count) => {
    const n = Math.min(count, filled);
    left.copyWithin(0, n, filled);
    right.copyWithin(0, n, filled);
    filled -= n;
  };

  const midL = new Float32Array(overlap);
  const midR = new Float32Array(overlap);
  const midMono = new Float32Array(overlap);
  let first = true;
  let skipCarry = 0;
  // The latest pieces: the input sample each starts at, and where it went.
  const pieces = [];
  let dropped = start;
  let made = 0;

  // Where in [0, seek) the input best continues the last piece's tail.
  const bestOffset = () => {
    let best = 0;
    let bestScore = -Infinity;
    const score = (offset) => {
      let dot = 0;
      let energy = 1e-9;
      for (let i = 0; i < overlap; i += 2) {
        const v = left[offset + i] + right[offset + i];
        dot += midMono[i] * v;
        energy += v * v;
      }
      return dot / Math.sqrt(energy);
    };
    for (let offset = 0; offset < seek; offset += 4) {
      const s = score(offset);
      if (s > bestScore) {
        bestScore = s;
        best = offset;
      }
    }
    const from = Math.max(0, best - 3);
    const to = Math.min(seek - 1, best + 3);
    for (let offset = from; offset <= to; offset += 1) {
      const s = score(offset);
      if (s > bestScore) {
        bestScore = s;
        best = offset;
      }
    }
    return best;
  };

  // Output made but not yet handed out.
  let outL = new Float32Array(step * 4);
  let outR = new Float32Array(step * 4);
  let outFilled = 0;
  const piece = () => {
    pull(window);
    const offset = first ? 0 : bestOffset();
    pieces.push({ from: dropped + offset, at: made });
    if (pieces.length > PIECES_KEPT) pieces.shift();
    made += step;
    if (outFilled + step > outL.length) {
      const grow = (array) => {
        const next = new Float32Array((outFilled + step) * 2);
        next.set(array.subarray(0, outFilled));
        return next;
      };
      outL = grow(outL);
      outR = grow(outR);
    }
    for (let i = 0; i < overlap; i += 1) {
      const w = first ? 1 : i / overlap;
      outL[outFilled + i] = midL[i] * (1 - w) + left[offset + i] * w;
      outR[outFilled + i] = midR[i] * (1 - w) + right[offset + i] * w;
    }
    const middle = seq - 2 * overlap;
    outL.set(left.subarray(offset + overlap, offset + overlap + middle), outFilled + overlap);
    outR.set(right.subarray(offset + overlap, offset + overlap + middle), outFilled + overlap);
    outFilled += step;
    const tail = offset + seq - overlap;
    for (let i = 0; i < overlap; i += 1) {
      midL[i] = left[tail + i];
      midR[i] = right[tail + i];
      midMono[i] = midL[i] + midR[i];
    }
    first = false;
    skipCarry += nominalSkip;
    const advance = Math.floor(skipCarry);
    skipCarry -= advance;
    drop(advance);
    dropped += advance;
  };

  const total = Math.floor(Math.max(0, opened.total - start) / tempo);
  return {
    total,
    get misses() { return opened.misses || 0; },
    heardAt(sample) {
      const half = overlap / 2;
      const piece = pieces.find(({ from }) => sample < from + step + half);
      return piece ? piece.at + Math.max(half, sample - piece.from) : null;
    },
    render(count) {
      while (outFilled < count) piece();
      const l = outL.slice(0, count);
      const r = outR.slice(0, count);
      outL.copyWithin(0, count, outFilled);
      outR.copyWithin(0, count, outFilled);
      outFilled -= count;
      return { left: l, right: r };
    },
  };
}
