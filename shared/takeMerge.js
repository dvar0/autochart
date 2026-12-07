// Keeping the takes a save never saw: used by the desktop app's main process
// when a patch is written to song.json (electron/libraryStore.cjs), by the
// page that holds the same song while it reloads (useGenerateProject.js), and
// by the browser library's merge (src/services/songSchema.js).
//
// A patch that sends a whole list of takes can't say which take it left out
// on purpose: a run commits its take to song.json just before the page
// reloads its copy, and that take must not go with the next rename. So the
// takes it removed travel beside the list (removedVersions, or a part's
// `removed`), and every other take on disk stays, after the ones sent.
export function withStoredTakes(takes, stored, removed = []) {
  if (!Array.isArray(takes) || !Array.isArray(stored)) return takes;
  const listed = new Set(takes.map((take) => take?.id).filter(Boolean));
  const gone = new Set(Array.isArray(removed) ? removed : []);
  const kept = stored.filter((take) => take?.id && !listed.has(take.id) && !gone.has(take.id));
  return kept.length ? [...takes, ...kept] : takes;
}

// One part over the copy already held: what the part sends wins, the takes it
// doesn't send stay, and each take it names in `removed` goes. A part sent
// without its takes keeps them all.
export function withStoredPart(part, stored) {
  const next = part || {};
  return {
    ...stored,
    ...next,
    ...(next.takes === undefined
      ? {}
      : { takes: withStoredTakes(next.takes, stored?.takes, next.removed) }),
  };
}

// Every part a save sends, over the parts the song already holds.
export function withStoredParts(parts, storedParts) {
  const merged = { ...(storedParts || {}) };
  for (const [part, next] of Object.entries(parts || {})) {
    merged[part] = withStoredPart(next, storedParts?.[part]);
  }
  return merged;
}
