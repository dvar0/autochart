// The feedback ask's rules: when the corner card may show, the export and
// timing gates, the release reset, and what blocks it
// (shared/feedbackAsk.js). Run with npm run test:feedback-ask
import assert from "node:assert/strict";
import {
  emptyFeedbackAsk, normalizeFeedbackAsk, noteExport, prepareAsk, noteShown, noteDismissed,
  noteFeedbackSent, noteNever, applyReleaseReset, compareVersions, prepareTip, noteTipShown,
  FIRST_ASK_EXPORTS, SECOND_ASK_DAYS, SECOND_ASK_EXPORTS, MAX_SHOWS, RESET_ASK_EXPORTS,
  TIP_ASK_EXPORTS, TIP_FEEDBACK_QUIET_DAYS,
} from "../shared/feedbackAsk.js";

const DAY = 86400000;
const now = Date.parse("2026-11-02T12:00:00Z");
const exportsTo = (state, n) => {
  let s = state;
  for (let i = 0; i < n; i += 1) s = noteExport(s);
  return s;
};

// ----- the first ask: at FIRST_ASK_EXPORTS, not one before -----
{
  let s = exportsTo(emptyFeedbackAsk(), FIRST_ASK_EXPORTS - 1);
  assert.equal(prepareAsk(s, {}, now).show, false);
  s = noteExport(s);
  assert.equal(s.exports, FIRST_ASK_EXPORTS);
  const r = prepareAsk(s, {}, now);
  assert.equal(r.show, true);
  const shown = noteShown(r.state, now);
  assert.equal(shown.shows, 1);
  assert.equal(shown.lastShownAt, now);
  assert.equal(shown.exportsAtLastShow, FIRST_ASK_EXPORTS);
}

// ----- the second ask: 14 days and 30 more exports later, and not before -----
{
  let s = noteShown(prepareAsk(exportsTo(emptyFeedbackAsk(), 15), {}, now).state, now);
  // Same day, many exports: no.
  s = exportsTo(s, 40);
  assert.equal(prepareAsk(s, {}, now).show, false);
  // 13 days later: no. 14 days later: yes.
  assert.equal(prepareAsk(s, {}, now + (SECOND_ASK_DAYS - 1) * DAY).show, false);
  assert.equal(prepareAsk(s, {}, now + SECOND_ASK_DAYS * DAY).show, true);
  // 14 days but only 29 more exports: no.
  let s2 = noteShown(prepareAsk(exportsTo(emptyFeedbackAsk(), 15), {}, now).state, now);
  s2 = exportsTo(s2, SECOND_ASK_EXPORTS - 1);
  assert.equal(prepareAsk(s2, {}, now + SECOND_ASK_DAYS * DAY).show, false);
  s2 = noteExport(s2);
  assert.equal(prepareAsk(s2, {}, now + SECOND_ASK_DAYS * DAY).show, true);
}

// ----- never more than 2 shows -----
{
  let s = noteShown(prepareAsk(exportsTo(emptyFeedbackAsk(), 15), {}, now).state, now);
  s = exportsTo(s, 30);
  s = noteShown(prepareAsk(s, {}, now + 14 * DAY).state, now + 14 * DAY);
  assert.equal(s.shows, MAX_SHOWS);
  s = exportsTo(s, 100);
  assert.equal(prepareAsk(s, {}, now + 400 * DAY).show, false);
}

// ----- feedback sent or "don't ask again" ends it -----
{
  let s = exportsTo(emptyFeedbackAsk(), 50);
  assert.equal(prepareAsk(noteFeedbackSent(s), {}, now).show, false);
  assert.equal(prepareAsk(noteNever(s), {}, now).show, false);
  // ...even from the second show.
  let s2 = noteShown(prepareAsk(exportsTo(emptyFeedbackAsk(), 15), {}, now).state, now);
  s2 = exportsTo(s2, 30);
  assert.equal(prepareAsk(noteFeedbackSent(s2), {}, now + 14 * DAY).show, false);
  assert.equal(prepareAsk(noteNever(s2), {}, now + 14 * DAY).show, false);
}

// ----- a release that asks again resets the show bookkeeping -----
{
  const release = { version: "0.4.0", asksFeedback: true };
  let s = noteShown(prepareAsk(exportsTo(emptyFeedbackAsk(), 20), {}, now).state, now);
  s = exportsTo(s, 30);
  s = noteShown(prepareAsk(s, {}, now + 14 * DAY).state, now + 14 * DAY); // both shows used
  assert.equal(prepareAsk(s, { release }, now + 30 * DAY).show, false); // without the flag it stays done showing
  const r = prepareAsk(s, { release }, now + 30 * DAY);
  assert.equal(r.show, false); // not yet: needs 5 more exports after the reset
  assert.equal(r.state.resetVersion, "0.4.0");
  assert.equal(r.state.shows, 0);
  assert.equal(r.state.done, false);
  assert.equal(r.state.never, false);
  assert.equal(r.state.exports, 50); // the export count is kept
  let after = exportsTo(r.state, RESET_ASK_EXPORTS - 1);
  assert.equal(prepareAsk(after, { release }, now + 31 * DAY).show, false);
  after = noteExport(after);
  assert.equal(prepareAsk(after, { release }, now + 31 * DAY).show, true);
  // A second reset for the same version doesn't reset again.
  const again = prepareAsk(after, { release }, now + 31 * DAY);
  assert.equal(again.state.resetVersion, "0.4.0");
  // "Don't ask again" survives a reset.
  const never = noteNever(s);
  const rNever = prepareAsk(never, { release }, now + 30 * DAY);
  assert.equal(rNever.state.never, true);
  assert.equal(prepareAsk(exportsTo(rNever.state, 10), { release }, now + 40 * DAY).show, false);
  // Someone new on a release with the flag still waits for the usual count.
  let fresh = prepareAsk(emptyFeedbackAsk(), { release }, now).state;
  assert.equal(fresh.resetVersion, "0.4.0");
  fresh = exportsTo(fresh, FIRST_ASK_EXPORTS - 1);
  assert.equal(prepareAsk(fresh, { release }, now).show, false);
  assert.equal(prepareAsk(noteExport(fresh), { release }, now).show, true);
  // An entry without the flag changes nothing.
  const plain = prepareAsk(s, { release: { version: "0.4.0", asksFeedback: false } }, now + 30 * DAY);
  assert.equal(plain.state.resetVersion, "");
  assert.equal(plain.show, false);
}

// ----- blocked while it can't be shown -----
{
  const s = exportsTo(emptyFeedbackAsk(), 20);
  assert.equal(prepareAsk(s, { busy: true }, now).show, false);       // generation or queue running
  assert.equal(prepareAsk(s, { sheetOpen: true }, now).show, false);   // a sheet is open
  assert.equal(prepareAsk(s, { setup: true }, now).show, false);       // setup page
  assert.equal(prepareAsk(s, { sessionBlocked: true }, now).show, false); // What's new / update / usage notice shown this session
  assert.equal(prepareAsk(s, { shownThisSession: true }, now).show, false); // already once this session
  assert.equal(prepareAsk(s, {}, now).show, true);
}

// ----- ignored counts as "not now" (✕): the second ask may still come -----
{
  let s = noteShown(prepareAsk(exportsTo(emptyFeedbackAsk(), 15), {}, now).state, now);
  s = noteDismissed(s); // closed with ✕ or ignored
  assert.equal(s.shows, 1);
  s = exportsTo(s, 30);
  assert.equal(prepareAsk(s, {}, now + 14 * DAY).show, true);
}

// ----- the tip card: once, ever, at TIP_ASK_EXPORTS -----
{
  // Feedback is settled here (sent), so the tip only waits for the exports.
  let s = exportsTo(noteFeedbackSent(emptyFeedbackAsk()), TIP_ASK_EXPORTS - 1);
  assert.equal(prepareTip(s, {}, now).show, false); // not one before
  s = noteExport(s);
  assert.equal(s.exports, TIP_ASK_EXPORTS);
  assert.equal(prepareTip(s, {}, now).show, true); // shows at the count
  // ...and keeps showing its mind at any later export count.
  assert.equal(prepareTip(exportsTo(s, 100), {}, now).show, true);
  // Once shown, never again — however many exports come after.
  const shown = noteTipShown(s);
  assert.equal(shown.tipShown, true);
  assert.equal(prepareTip(exportsTo(shown, 100), {}, now + 400 * DAY).show, false);
  // The ask's flags don't gate the tip: "Don't ask again" leaves it alive.
  assert.equal(prepareTip(exportsTo(noteNever(emptyFeedbackAsk()), TIP_ASK_EXPORTS), {}, now).show, true);
}

// ----- the tip never shares a session with the ask -----
{
  const s = exportsTo(noteFeedbackSent(emptyFeedbackAsk()), 60);
  assert.equal(prepareTip(s, { shownThisSession: true }, now).show, false);
}

// ----- and not within a few days of the ask showing -----
{
  const base = { ...emptyFeedbackAsk(), shows: 1, lastShownAt: now - 2 * DAY };
  const s = exportsTo(base, 60);
  assert.equal(prepareTip(s, {}, now).show, false); // 2 days after the ask
  assert.equal(prepareTip(s, {}, now + DAY).show, true); // TIP_FEEDBACK_QUIET_DAYS later
}

// ----- when both are due, the ask wins and the tip waits -----
{
  const s = exportsTo(emptyFeedbackAsk(), 50);
  assert.equal(prepareAsk(s, {}, now).show, true); // the ask is due...
  assert.equal(prepareTip(s, {}, now).show, false); // ...so the tip waits
  const shown = noteShown(prepareAsk(s, {}, now).state, now);
  assert.equal(prepareTip(shown, {}, now).show, false); // within the quiet days
  assert.equal(prepareTip(shown, {}, now + (TIP_FEEDBACK_QUIET_DAYS + 1) * DAY).show, true); // the ask isn't due again
  // A release that asks again counts as due too.
  const reset = applyReleaseReset(shown, "0.4.0");
  const after = exportsTo(reset, RESET_ASK_EXPORTS);
  const ctx = { release: { version: "0.4.0", asksFeedback: true } };
  assert.equal(prepareAsk(after, ctx, now + 30 * DAY).show, true);
  assert.equal(prepareTip(after, ctx, now + 30 * DAY).show, false);
}

// ----- the tip is blocked while it can't be shown -----
{
  const s = exportsTo(noteFeedbackSent(emptyFeedbackAsk()), 60);
  assert.equal(prepareTip(s, { busy: true }, now).show, false);       // generation or queue running
  assert.equal(prepareTip(s, { sheetOpen: true }, now).show, false);  // a sheet is open
  assert.equal(prepareTip(s, { setup: true }, now).show, false);      // setup page
  assert.equal(prepareTip(s, { sessionBlocked: true }, now).show, false); // a notice shown this session
  assert.equal(prepareTip(s, {}, now).show, true);
}

// ----- a release reset doesn't bring the tip back -----
{
  const shown = noteTipShown(exportsTo(emptyFeedbackAsk(), 60));
  const r = applyReleaseReset(shown, "0.4.0");
  assert.equal(r.tipShown, true);
  assert.equal(prepareTip(r, { release: { version: "0.4.0", asksFeedback: true } }, now).show, false);
}

// ----- stored values are normalized -----
{
  assert.deepEqual(normalizeFeedbackAsk(null), emptyFeedbackAsk());
  assert.deepEqual(normalizeFeedbackAsk("junk"), emptyFeedbackAsk());
  assert.deepEqual(normalizeFeedbackAsk({ exports: "12", shows: 1.7, done: 1, lastShownAt: "no", tipShown: "yes" }), {
    exports: 12, shows: 1, lastShownAt: null, exportsAtLastShow: 0, done: false, never: false, resetVersion: "", tipShown: false,
  });
  assert.equal(normalizeFeedbackAsk({ tipShown: true }).tipShown, true);
  assert.equal(normalizeFeedbackAsk({ tipShown: 1 }).tipShown, false);
  assert.equal(compareVersions("", "0.1.0") < 0, true);
  assert.equal(compareVersions("0.3.0", "0.3.0"), 0);
  assert.equal(compareVersions("0.10.0", "0.9.9") > 0, true);
  // applyReleaseReset keeps never and exports.
  const r = applyReleaseReset({ ...emptyFeedbackAsk(), exports: 42, never: true, shows: 2, done: true }, "0.4.0");
  assert.equal(r.exports, 42);
  assert.equal(r.never, true);
  assert.equal(r.shows, 0);
  assert.equal(r.done, false);
  assert.equal(r.exportsAtLastShow, 42);
}

console.log("feedback ask: passed");
