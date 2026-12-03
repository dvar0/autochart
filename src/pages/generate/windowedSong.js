// A song served from decoded windows instead of one whole array, for a
// streaming (long) song whose bytes never cross into the renderer. Samples
// come from cached chunks (decodeWindow(startSample, countSamples) -> a
// Float32Array of interleaved stereo); chunks around the playhead are
// prefetched while playing and a small LRU keeps memory bounded (a few tens
// of MB). Reads stay synchronous: a sample whose chunk isn't decoded yet
// reads as silence and is counted in `misses` — the stem stream's caller
// (GameEngine) waits for readyAt() before starting the voice, so the
// streaming <audio> element stays audible until the stem's window is there
// and no silent hole is ever played.
export function createWindowedSong({
  rate,
  durationSamples,
  chunkSeconds = 12,
  keepChunks = 6,
  decodeWindow,
  cancelWindows = null,
}) {
  const chunkSamples = Math.max(rate, Math.round(chunkSeconds * rate));
  const length = Math.max(0, Math.round(durationSamples));
  const chunks = new Map(); // chunk index -> { data: Float32Array | null }
  const pending = new Map(); // chunk index -> Promise
  let misses = 0;
  let hotFrom = 0;
  let hotTo = 0;

  function ensureIndex(index) {
    const cached = chunks.get(index);
    if (cached && cached.data) return null;
    let promise = pending.get(index);
    if (!promise) {
      const start = index * chunkSamples;
      const count = Math.min(chunkSamples, Math.max(1, length - start));
      // A retarget may have dropped this decode and a newer one taken its
      // place: only the decode still listed clears the entry.
      const settle = () => { if (pending.get(index) === promise) pending.delete(index); };
      promise = Promise.resolve()
        .then(() => decodeWindow(start, count, index))
        .then((data) => {
          settle();
          chunks.set(index, { data });
          evict();
        })
        .catch((err) => {
          settle();
          throw err;
        });
      pending.set(index, promise);
      promise.catch(() => {});
    }
    return promise;
  }

  // Drops ready chunks outside the hot range once more than keepChunks are
  // held; the hot range itself is never evicted.
  function evict() {
    if (chunks.size <= keepChunks) return;
    const hot0 = Math.floor(Math.max(0, hotFrom) / chunkSamples);
    const hot1 = Math.floor(Math.max(0, hotTo) / chunkSamples);
    const evictable = [...chunks.keys()]
      .filter((index) => chunks.get(index).data && (index < hot0 || index > hot1))
      .sort((a, b) => a - b);
    while (chunks.size > keepChunks && evictable.length) {
      chunks.delete(evictable.shift());
    }
  }

  // Makes sure every chunk covering [from, to) is decoded (or decoding);
  // resolves when they all are.
  // The range asked for last is the one kept from eviction.
  function ensureRange(from, to) {
    hotFrom = from;
    hotTo = to;
    const promises = [];
    const first = Math.max(0, Math.floor(from / chunkSamples));
    const last = Math.max(first, Math.floor(Math.min(to, Math.max(0, length - 1)) / chunkSamples));
    for (let index = first; index <= last; index += 1) {
      const promise = ensureIndex(index);
      if (promise) promises.push(promise);
    }
    if (!promises.length) return null;
    return Promise.all(promises).then(() => null);
  }

  return {
    length,
    chunkSamples,
    // Samples of one chunk ahead of the playhead, prefetched with it.
    aheadSamples: 3 * chunkSamples,
    get misses() {
      return misses;
    },
    // Synchronous sample read; 0 where the window isn't decoded yet.
    at(channel, sample) {
      if (sample < 0 || sample >= length) return 0;
      const index = Math.floor(sample / chunkSamples);
      const chunk = chunks.get(index);
      if (!chunk || !chunk.data) {
        misses += 1;
        return 0;
      }
      const value = chunk.data[2 * (sample - index * chunkSamples) + channel];
      return value === undefined ? 0 : value;
    },
    // The promise for the chunks around `sample` — one window of lookback
    // (the stem stream's frames reach back that far) and a few ahead — or
    // null when they're all decoded already.
    readyAt(sample) {
      const clamped = Math.max(0, Math.min(sample, Math.max(0, length - 1)));
      const lookback = Math.round(0.15 * rate);
      return ensureRange(clamped - lookback, clamped + 3 * chunkSamples);
    },
    ensureRange,
    // A seek or a new pick: cancel the decodes that don't cover [from, to).
    retarget(from, to) {
      hotFrom = from;
      hotTo = to;
      if (cancelWindows) cancelWindows([[from / rate, to / rate]]);
      for (const [index, promise] of [...pending.entries()]) {
        const start = index * chunkSamples;
        if (start >= to || start + chunkSamples <= from) pending.delete(index);
      }
      if (chunks.size > keepChunks) evict();
    },
  };
}
