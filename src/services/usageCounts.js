// Counts that start in the UI, in both apps. Web: the browser version's
// counts (src/web/usageCounts.js). Desktop: one payload through the preload
// bridge, and electron/usageCounts.cjs does the rest. Fire and forget: a
// count never waits, throws or changes anything.
//
// Also keeps edit sessions for `edit_saved`: one count per take edited in an
// Edit tab that had at least one edit applied, from opening it until leaving
// the tab (or the page). The "Edit N" copy that takes over from the take on
// the first change keeps the session: editors key it on the take they opened.
import { getAutochartBridge } from "./runtimeBridge.js";
import { count as webCount } from "../web/usageCounts.js";
import { changesRange } from "../../shared/usageFields.js";

export function count(event, fields = {}) {
  const bridge = getAutochartBridge();
  if (bridge?.usage?.count) {
    // The desktop bridge takes one payload; the web bridge mirrors count().
    if (bridge.platform && bridge.platform !== "web") {
      try { bridge.usage.count({ event, ...fields }); } catch { /* Best-effort. */ }
      return;
    }
    bridge.usage.count(event, fields);
    return;
  }
  webCount(event, fields);
}

// ----- edit sessions -----

// key -> { changes, fields }. Only the take being edited is in here; a count
// leaves once its session ends. `fields` are the first op's (part, difficulty,
// source, model): the session counts the take it opened, so the "Edit N" copy
// that takes over mid-session doesn't change what it says.
const editSessions = new Map();

function sendEditSaved(session) {
  const changes = changesRange(session.changes);
  if (!changes) return;
  count("edit_saved", { ...session.fields, changes });
}

// One mutating edit operation applied in a session. `key` is the editor's
// session (the take it opened); a different key ends the old session first,
// so leaving a take behind never loses its count.
export function editOp(key, fields) {
  if (!key) return;
  for (const [oldKey, session] of editSessions) {
    if (oldKey !== key) {
      editSessions.delete(oldKey);
      sendEditSaved(session);
    }
  }
  if (editSessions.has(key)) {
    editSessions.get(key).changes += 1;
    return;
  }
  editSessions.set(key, { changes: 1, fields: fields || {} });
}

// Ends a session: counts it when at least one change was applied. Never
// counts twice for one session.
export function editFlush(key) {
  if (!key) return;
  const session = editSessions.get(key);
  if (!session) return;
  editSessions.delete(key);
  if (session.changes > 0) sendEditSaved(session);
}

// A page hidden or closed sends whatever is still open.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const key of [...editSessions.keys()]) editFlush(key);
  });
}
