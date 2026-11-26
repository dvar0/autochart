// Saves that must land before the app closes: editors register a flush for
// edits still waiting on their autosave, and every project write is tracked
// while it runs.

const flushers = new Set();
const running = new Set();

// `flush` writes whatever its editor has pending; it may return a promise.
// Returns the function that unregisters it.
export function registerPendingSave(flush) {
  flushers.add(flush);
  return () => flushers.delete(flush);
}

// Tracks a project write until it settles, and returns it.
export function trackSave(promise) {
  running.add(promise);
  const done = () => running.delete(promise);
  promise.then(done, done);
  return promise;
}

// Runs every flush, then waits until no tracked write is left (a flush, or a
// write that lands, can start another).
export async function flushPendingSaves() {
  await Promise.allSettled([...flushers].map((flush) => Promise.resolve().then(flush)));
  while (running.size) await Promise.allSettled([...running]);
}
