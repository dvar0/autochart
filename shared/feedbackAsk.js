// The rules for the once-in-a-while feedback ask (the corner card,
// components/FeedbackNudge.jsx). Pure decisions only, no React and no
// Electron: given the stored state, the app's context and the clock, should
// the ask show, and what is the next state. The renderer keeps the state in
// settings on desktop (electron/settingsStore.cjs) and in localStorage on the
// web (src/services/feedbackAsk.js); both normalize with the helpers here.
// scripts/test-feedback-ask.mjs covers the rules.

// First ask after this many successful exports.
export const FIRST_ASK_EXPORTS = 5;
// Second ask: at least this many days after the first, and this many more
// exports since it.
export const SECOND_ASK_DAYS = 14;
export const SECOND_ASK_EXPORTS = 30;
// Never more than this many shows in total.
export const MAX_SHOWS = 2;
// After a release that asks again (a What's new entry with asksFeedback), the
// ask may come once more after this many more exports.
export const RESET_ASK_EXPORTS = 5;
// The tip card (components/TipNudge.jsx) comes once, ever, after this many
// successful exports — and never near the feedback ask (see prepareTip).
export const TIP_ASK_EXPORTS = 10;
// The tip waits this many days after the feedback card last showed.
export const TIP_FEEDBACK_QUIET_DAYS = 3;

export function emptyFeedbackAsk() {
  return {
    exports: 0,
    shows: 0,
    lastShownAt: null,
    exportsAtLastShow: 0,
    done: false,
    never: false,
    resetVersion: "",
    tipShown: false,
  };
}

function countOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Cleans a stored value into a valid state; anything unknown or mistyped
// falls back to the defaults.
export function normalizeFeedbackAsk(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyFeedbackAsk();
  const lastShownAt = Number(value.lastShownAt);
  return {
    exports: countOf(value.exports),
    shows: countOf(value.shows),
    lastShownAt: Number.isFinite(lastShownAt) && lastShownAt > 0 ? Math.floor(lastShownAt) : null,
    exportsAtLastShow: countOf(value.exportsAtLastShow),
    done: value.done === true,
    never: value.never === true,
    resetVersion: typeof value.resetVersion === "string" ? value.resetVersion : "",
    tipShown: value.tipShown === true,
  };
}

// "0.4.0" vs "0.3.1"; an empty version is older than any release.
export function compareVersions(a, b) {
  const parts = (v) => String(v || "").split("-")[0].split(".").map((p) => Number(p) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) < (right[i] || 0) ? -1 : 1;
  }
  return 0;
}

// One successful export (Export, Save to Clone Hero / YARG). Save all /
// Export all count each song, so they call this once per song.
export function noteExport(state, count = 1) {
  const s = normalizeFeedbackAsk(state);
  const n = Number(count);
  return { ...s, exports: s.exports + (Number.isFinite(n) && n > 0 ? Math.floor(n) : 1) };
}

// A big release can ask again: a What's new entry for the running version may
// carry asksFeedback. When it does and the state hasn't been reset for that
// version yet, the show/done bookkeeping resets (never and the export count
// stay), so the ask may come once more.
export function applyReleaseReset(state, version) {
  const s = normalizeFeedbackAsk(state);
  return {
    ...s,
    shows: 0,
    done: false,
    lastShownAt: null,
    exportsAtLastShow: s.exports,
    resetVersion: String(version || ""),
  };
}

// Decides whether the ask may show now. `ctx` says what the app is doing:
// busy (a generation or the queue runs), sheetOpen (What's new, the update
// sheet, the usage notice or the feedback sheet is open), setup (the setup
// page), sessionBlocked (What's new, the update sheet or the usage notice was
// shown in this session), shownThisSession (the card already showed once this
// session), and release (the running version's What's new entry, when it has
// one). Returns the state to store and whether to show the card.
export function prepareAsk(state, ctx = {}, now = Date.now()) {
  let next = normalizeFeedbackAsk(state);
  const release = ctx.release;
  if (release && release.asksFeedback === true && compareVersions(next.resetVersion, release.version) < 0) {
    next = applyReleaseReset(next, release.version);
  }
  return { state: next, show: canShow(next, ctx, now) };
}

function canShow(state, ctx, now) {
  if (state.done || state.never) return false;
  if (state.shows >= MAX_SHOWS) return false;
  if (ctx.busy || ctx.sheetOpen || ctx.setup || ctx.sessionBlocked || ctx.shownThisSession) return false;
  if (state.shows === 0) {
    // The first ask comes at the export threshold; after a release reset,
    // also only once a few more exports came since.
    if (state.exports < FIRST_ASK_EXPORTS) return false;
    return !state.resetVersion || state.exports - state.exportsAtLastShow >= RESET_ASK_EXPORTS;
  }
  const days = state.lastShownAt ? (now - state.lastShownAt) / 86400000 : Infinity;
  return days >= SECOND_ASK_DAYS && state.exports - state.exportsAtLastShow >= SECOND_ASK_EXPORTS;
}

// Would the feedback ask show right now (the release reset included, as
// prepareAsk applies it)? The tip defers to it.
function feedbackDue(state, ctx, now) {
  let s = state;
  const release = ctx.release;
  if (release && release.asksFeedback === true && compareVersions(s.resetVersion, release.version) < 0) {
    s = applyReleaseReset(s, release.version);
  }
  return canShow(s, ctx, now);
}

// Decides whether the tip card may show now. It comes after the feedback ask
// and never beside it: not in a session where the ask showed, not within a few
// days of it showing, and not while it is due (the ask wins, the tip waits for
// a later session). The ask's own blockers apply too. It shows once, ever —
// tipShown ends it however it goes. Returns the state to store and whether to
// show the card.
export function prepareTip(state, ctx = {}, now = Date.now()) {
  const next = normalizeFeedbackAsk(state);
  return { state: next, show: canShowTip(next, ctx, now) };
}

function canShowTip(state, ctx, now) {
  if (state.tipShown) return false;
  if (state.exports < TIP_ASK_EXPORTS) return false;
  if (ctx.busy || ctx.sheetOpen || ctx.setup || ctx.sessionBlocked) return false;
  if (ctx.shownThisSession) return false;
  if (state.lastShownAt && now - state.lastShownAt < TIP_FEEDBACK_QUIET_DAYS * 86400000) return false;
  return !feedbackDue(state, ctx, now);
}

// Records that the card was shown.
export function noteShown(state, now = Date.now()) {
  const s = normalizeFeedbackAsk(state);
  return { ...s, shows: s.shows + 1, lastShownAt: Math.floor(now), exportsAtLastShow: s.exports };
}

// Records that the tip card showed. It never shows again.
export function noteTipShown(state) {
  return { ...normalizeFeedbackAsk(state), tipShown: true };
}

// The card was closed with ✕, or ignored (the page changed while it was
// open): "not now". Nothing is recorded, so the second ask may still come.
export function noteDismissed(state) {
  return normalizeFeedbackAsk(state);
}

// Feedback was sent, from the card or from the Help menu's sheet.
export function noteFeedbackSent(state) {
  return { ...normalizeFeedbackAsk(state), done: true };
}

// "Don't ask again".
export function noteNever(state) {
  return { ...normalizeFeedbackAsk(state), never: true };
}
