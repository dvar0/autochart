// A cheap fingerprint of a song's bytes, so caches key a song by what's in it
// instead of by the buffer: the same song loaded again (a project reopened, a
// page revisited) keeps its key and everything made from it. FNV-1a over the
// two ends and a strided sample of the middle, computed once per buffer.
const prints = new WeakMap(); // ArrayBuffer -> fingerprint
const EDGE = 1 << 16; // bytes hashed at each end
const MIDDLE = 1 << 16; // bytes sampled across the middle
const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

export function songFingerprint(bytes) {
  const found = prints.get(bytes);
  if (found) return found;
  const view = new Uint8Array(bytes);
  let hash = FNV_OFFSET;
  const mix = (i) => {
    hash ^= view[i];
    hash = Math.imul(hash, FNV_PRIME);
  };
  const n = view.length;
  const tail = Math.max(n - EDGE, EDGE);
  for (let i = 0, end = Math.min(EDGE, n); i < end; i++) mix(i);
  for (let i = tail; i < n; i++) mix(i);
  const stride = Math.max(1, Math.floor((tail - EDGE) / MIDDLE));
  for (let i = EDGE; i < tail; i += stride) mix(i);
  const print = `${n}:${(hash >>> 0).toString(36)}`;
  prints.set(bytes, print);
  return print;
}
