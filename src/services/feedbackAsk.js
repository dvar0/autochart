// The feedback ask's stored state and its events, on top of the pure rules in
// shared/feedbackAsk.js. Desktop keeps the state in settings (the
// `feedbackAsk` key, normalized by electron/settingsStore.cjs and read and
// written through the same settings bridge as everything else); the browser
// version keeps it in localStorage, with every access wrapped since storage
// can be blocked. Exports call noteExportForFeedback (one shared call at every
// successful Export / Save to Clone Hero / YARG, Save all and Export all
// included); after each, the app asks maybeShowAsk whether to show the card.
import { getAppSettings, updateAppSettings, readStored, writeStored } from "./appSettings.js";
import { isWebApp } from "./runtimeBridge.js";
import {
  emptyFeedbackAsk, normalizeFeedbackAsk, noteExport, prepareAsk, noteShown,
  noteFeedbackSent, noteNever, prepareTip, noteTipShown,
} from "../../shared/feedbackAsk.js";

const STORAGE_KEY = "autochart.feedbackAsk";

async function loadAsk() {
  if (!isWebApp()) {
    const settings = await getAppSettings().catch(() => null);
    return normalizeFeedbackAsk(settings?.feedbackAsk);
  }
  try {
    return normalizeFeedbackAsk(JSON.parse(readStored(STORAGE_KEY) || "null"));
  } catch {
    return emptyFeedbackAsk();
  }
}

// Writes only when something changed, so checking the ask often doesn't rewrite
// the settings file.
async function saveAsk(state, current) {
  const next = normalizeFeedbackAsk(state);
  if (current && JSON.stringify(next) === JSON.stringify(normalizeFeedbackAsk(current))) return next;
  if (!isWebApp()) {
    await updateAppSettings({ feedbackAsk: next }).catch(() => {});
  } else {
    try {
      writeStored(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage blocked: the state still applies for this session.
    }
  }
  return next;
}

// Every read-change-write of the state runs one after another, so an export
// counted while the ask is being decided can't overwrite it.
let chain = Promise.resolve();
function locked(task) {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

const listeners = new Set();

// The app subscribes to know an export was counted, and re-checks the ask.
export function subscribeFeedbackAsk(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  for (const listener of [...listeners]) listener();
}

// One shared call at every successful export. `count` is how many songs went
// out (Save all / Export all from the queue count each song).
export async function noteExportForFeedback(count = 1) {
  const next = await locked(async () => {
    const current = await loadAsk();
    return saveAsk(noteExport(current, count), current);
  });
  emit();
  return next;
}

// Whether the ask may show now, given the app's context (see prepareAsk),
// read through getContext right when it's decided. When it may, the show is
// recorded and true is returned.
export function maybeShowAsk(getContext) {
  return locked(async () => {
    const current = await loadAsk();
    const { state, show } = prepareAsk(current, getContext(), Date.now());
    const next = show ? noteShown(state, Date.now()) : state;
    await saveAsk(next, current);
    return show;
  });
}

// Whether the tip card may show now (see prepareTip), checked right after an
// export once the ask itself didn't show. When it may, the show is recorded —
// for good — and true is returned.
export function maybeShowTip(getContext) {
  return locked(async () => {
    const current = await loadAsk();
    const { state, show } = prepareTip(current, getContext(), Date.now());
    const next = show ? noteTipShown(state) : state;
    await saveAsk(next, current);
    return show;
  });
}

// Feedback was sent, from the corner card or the Help menu's sheet: never ask
// again.
export function markFeedbackSent() {
  return locked(async () => {
    const current = await loadAsk();
    return saveAsk(noteFeedbackSent(current), current);
  });
}

// "Don't ask again".
export function markNeverAskAgain() {
  return locked(async () => {
    const current = await loadAsk();
    return saveAsk(noteNever(current), current);
  });
}
