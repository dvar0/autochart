/**
 * Play session: owns a YARG engine (the JS port under ./yarg) for one part and difficulty of one chart, and
 * exposes it to the highway as renderer-ready notes, live judgement, stats and events.
 *
 * The session drives the engine exactly like the game does (see scripts/yarg-engine/runJs.mjs): the track is
 * cloned, drum activation flags are set (RightmostNote), the default engine preset and star thresholds are
 * used, `isBot` is false, `setSpeed` is called right after creation, and starting mid-song uses YARG's practice
 * section path. Inputs go into the engine with the chart time they are given, in the order they arrive;
 * `update` gets the frame time. Nothing is rounded, sorted or batched here.
 *
 * -------------------------------------------------------------------------------------------------------------
 * API
 * -------------------------------------------------------------------------------------------------------------
 *
 *   import { createPlaySession, PlayError } from "./session.js";
 *
 *   const session = createPlaySession({
 *     chartText,                 // the .chart text (required)
 *     iniText = null,            // the song.ini text/bytes, when there is one (hopo frequency, pro_drums, ...)
 *     part,                      // "guitar" | "bass" | "drums"
 *     difficulty,                // "easy" | "medium" | "hard" | "expert" | "expertPlus" (drums only for expertPlus)
 *     proDrums = true,           // drums: true = ProDrums (toms and cymbals are different inputs), false = 4-lane
 *     songSpeed = 1,             // engine song speed (see "Speed" below)
 *   });
 *
 * Errors: everything thrown by createPlaySession is a `PlayError` with a stable `code` the UI can translate
 * (no text is produced here):
 *   "bad-options"         part/difficulty/chartText missing or not one of the values above
 *   "chart-load-failed"   YARG rejected the chart (`error.cause` is the original error)
 *   "difficulty-missing"  the chart has no notes for that part/difficulty (`error.detail = { part, difficulty, available }`,
 *                         `available` lists the difficulty keys it does have, lower-case)
 * `start()` never throws for a finite time (see start()); it throws "disposed" after dispose().
 *
 * Note on drums charts: the app's own .chart export writes cymbal markers (`N 66..68`), so a chart without a
 * song.ini loads as pro drums; with `proDrums: false` the same chart is played as plain 4-lane (a cymbal and a
 * tom of the same colour are then the same input). When unsure which one a chart is meant for, assume pro.
 *
 * Properties
 *   session.part, session.difficulty, session.proDrums, session.songSpeed
 *   session.notes           Renderer-ready notes (array, same objects for the whole life of the session, sorted
 *                           by time). Built once from YARG's loaded notes, so what you see is what the engine
 *                           judges (HOPOs/taps, chords, open notes, sustains, star power, cymbals, kick come
 *                           from YARG's loader; do NOT run annotateNotes/markStarNotes on them). One render note
 *                           per YARG chord (parent note); fields:
 *                             index        position in `notes`
 *                             tick, time, endTime, sustain (ticks; 0 = no sustain; endTime = time when none)
 *                             frets        guitar: fret lanes 0..4 (green..orange), [] for an open note
 *                                          drums: pad lanes 0..3 (red, yellow, blue, green); no kick
 *                             open         guitar: open note. drums: false
 *                             kind         "strum" | "hopo" | "tap"  (drums: "strum")
 *                             hopo, tap    booleans (kind === "hopo" / "tap")
 *                             force        false (YARG's loader already resolved forcing)
 *                             star         inside a star power phrase;  starStart / starEnd: first / last note
 *                             solo         inside a solo section
 *                             kick         drums: the chord has a kick;  doubleKick: it is the 2x kick (ExpertPlus)
 *                             cymbals      drums: lanes (subset of frets) that are cymbals
 *                             pads         drums: one entry per pad of the chord, each judged on its own:
 *                                          { lane: 0..3 | "kick", cymbal, kick, doubleKick,
 *                                            dynamic: "neutral" | "ghost" | "accent", child: -1 (the parent) | n }
 *                             activator    drums: star power activation note (end of a fill)
 *                             lanePhrase   null | "tremolo" | "trill" | "kick"  (drum rolls / guitar trills)
 *                             yargIndex    index of the chord in YARG's full note list; the YARG note of pad
 *                                          `child` is `session.yargNote(note, child)`
 *                             judged, result, visualHeld, sustainDropped   the GameEngine-style flags, kept in
 *                                          sync with `play` for code that already reads them
 *                             play         the live judgement, mutated in place (never reallocated):
 *                                            state    "pending" | "hit" | "missed" | "skipped"
 *                                                     "skipped": before the start time (never judged).
 *                                                     A chord is "pending" until all its pads are resolved,
 *                                                     then "hit" if all were hit, else "missed".
 *                                            hitTime  engine time of the (last) hit, or null
 *                                            sustain  "none" | "held" | "dropped" | "done"
 *                                            auto     true when the engine resolved it without an input (drum
 *                                                     star power activator skip): no flash wanted
 *                                            padsHit  drums: pads hit so far;  padCount: pads in the chord
 *                                            pads     drums: [{ state, hitTime, velocity }] parallel to `pads`
 *   session.stats           Live stats object (same object every time, updated in place when read; copy it if
 *                           you need a history): { combo, maxCombo, multiplier, maxMultiplier, score, stars, notesHit,
 *                           notesMissed, totalNotes, overstrums, overhits,
 *                           starPower: { amount 0..1, active, ready }, soloActive, soloNotesHit, soloTotal,
 *                           percent, finished }.
 *                           multiplier is the score multiplier incl. star power (e.g. 4, 8); maxMultiplier the
 *                           top one a streak reaches without star power (4, or 6 on bass). overstrums counts
 *                           guitar overstrums and overhits drum overhits (the other stays 0). notesMissed
 *                           counts notes the engine marked missed (a chord pad on drums counts each pad, like
 *                           totalNotes). `finished` is true when every note is resolved and no sustain is held.
 *   session.heldLanes       Live object { lanes: boolean[], kick, open, mask } (same object, updated in place).
 *                           Guitar: lanes[0..4] are the frets the engine considers held (its effective button
 *                           mask), `open` true when none is held. Drums: lanes[0..3] (red, yellow, blue, green)
 *                           and `kick` are lit for a short pulse after each pad input (drums are momentary),
 *                           until the next `update` past DRUM_PULSE_SECONDS, or until a release (value 0).
 *   session.state           "idle" (before start) | "playing" | "paused" | "disposed"
 *   session.startTime       chart time passed to start(), session.startTick the tick the engine starts at
 *   session.practice        true when the practice-section path is in use (see start())
 *   session.engine          the YARG engine (for debugging/tests only)
 *   session.yargNote(note, child = -1)   the YARG note behind a render note (parent, or child pad/note `child`)
 *
 * Methods
 *   session.start(chartTime = 0, options = {})
 *       Begins play from `chartTime`. Builds a fresh engine and resets all judgement.
 *       - If no note lies before `chartTime` (the start of the song, or a time before the first note) it uses
 *         the normal full-track engine: song speed = songSpeed, no reset.
 *       - Otherwise it uses YARG's practice-section path from the first chord at or after `chartTime`:
 *         startTick = that chord's tick (nothing is subtracted), only chords with tick >= startTick are played
 *         (TrackPlayer.SetPracticeSection(startTick, uint.MaxValue): engine.reset(true), first note's previous
 *         and last note's next overridden); the engine speed is max(songSpeed, 1) like TrackPlayer does for
 *         practice. A sustain that began before the start is not played. Chords before it get
 *         play.state "skipped" and are not counted in stats. If `chartTime` is after the last chord the
 *         last chord is played (an engine always has at least one note).
 *       May be called again at any time (seek / restart): everything is rebuilt, `session.notes` stays the same
 *       array of the same objects.
 *       `options.practice` (true/false) forces the practice path or the full-track engine regardless of the
 *       time (the parity tests use it; the UI should leave it out).
 *       The first `update()` should use a time >= the one passed here.
 *       Star power doubles the multiplier the way the game's band manager does (updateBandMultiplier).
 *       Other `options` (tests only): endTick, starPowerActivation, bandMultiplier: false.
 *   session.queueInput(action, value, chartTime) -> boolean
 *       Queues one input with its own chart time (seconds; apply the input-offset calibration before, see
 *       clock.js). Returns false when the input was ignored (not started, paused, unknown action, wrong part).
 *       Guitar actions (value: boolean; whammy: 0..1):
 *         "green" "red" "yellow" "blue" "orange" "strumUp" "strumDown" "starPower" "whammy"
 *       Drum actions (value: velocity 0..1 for a hit, 0/false for the release of the pad; true = 1):
 *         "kick" "kick2" "red" "yellowTom" "blueTom" "greenTom" "yellowCymbal" "blueCymbal" "greenCymbal"
 *       Mapping (FORMAT.md section 4): guitar frets = GuitarAction.Fret1..Fret5, strums = StrumUp/StrumDown,
 *       starPower = StarPower, whammy = Whammy (axis); drums = DrumsAction RedDrum/YellowDrum/BlueDrum/GreenDrum,
 *       YellowCymbal/BlueCymbal/GreenCymbal, Kick (kick2, the second pedal, is the same Kick action: YARG has
 *       only one kick input and tells 1x from 2x notes only in the chart). Drum inputs are always axis floats.
 *       With pro drums a tom note needs a tom action and a cymbal note a cymbal action (the wrong one is an
 *       overhit); without (proDrums: false) either works for the lane of its colour.
 *       Inputs may carry a time earlier than the last update; the engine clamps them itself.
 *       While paused, guitar inputs are ignored but remembered (see pause()); drum inputs are dropped.
 *   session.update(chartTime)
 *       Calls engine.update once. Call it once per animation frame with the frame's chart time (the same
 *       calibrated timeline the inputs use). No-op while paused or before start().
 *   session.pause()
 *   session.resume(chartTime)
 *       Mirror BasePlayer: inputs are ignored while paused. Guitar remembers, per action, the buttons whose state
 *       changed while paused and re-sends them at `chartTime` on resume (ShouldUpdateInputsOnResume = true);
 *       drums do not (false). `resume` does not call update.
 *   session.on(event, fn) -> unsubscribe function
 *       Events (payloads are live objects, do not keep the `note` around mutated; `time` is the engine time of
 *       the event, i.e. the input's chart time or the update time):
 *         "hit"            { note, pad, lane, time, velocity }      pad: the pad entry (drums) or null; lane: drums
 *                                                  lane 0..3 | "kick", guitar null (use note.frets / note.open).
 *                                                  Not sent for auto-resolved notes (play.auto).
 *         "miss"           { note, pad, lane, time }
 *         "padHit"         { action, lane, hit, overhit, velocity, time }   drums: every pad strike, hit or not
 *                                                  (for pad lights/sounds); lane 0..3 | "kick" | null
 *         "overstrum"      { time }                guitar
 *         "overhit"        { lane, time }          drums (lane of the pad that overhit, or null)
 *         "sustainStart"   { note, time }
 *         "sustainEnd"     { note, finished, time }   finished: held to the end (false: dropped or released early)
 *         "starPower"      { active, time }        activated / ended
 *         "starPowerReady" { time }                enough star power to activate
 *         "starPowerPhraseHit" { note, time }  /  "starPowerPhraseMissed" { note, time }
 *         "soloStart"      { solo, time }          solo: { noteCount, notesHit, soloBonus, startTick, endTick }
 *         "soloEnd"        { solo, notesHit, noteCount, bonus, time }
 *         "comboReset"     { time }
 *         "finished"       { time }                once, when the last note is resolved and no sustain is held
 *   session.dispose()
 *       Detaches the engine and clears the listeners. The session cannot be used afterwards.
 *
 * Speed: the engine's song speed only scales sustain-drop leniency and similar real-time windows; the app has
 * no playback-rate control, so leave `songSpeed` at 1 unless the UI plays audio at another rate (chart times
 * passed in are always chart seconds).
 *
 * Time base: YARG note times are tempo-map times with no song offset, which is the same thing as the app's
 * `chartTime` (see GameEngine.chartTime and clock.js).
 */

import { GUITAR_ACTIONS, DRUM_ACTIONS } from "./actions.js";
import { loadSongChart } from "./yarg/chart/loadSongChart.js";
import { Instrument, Difficulty, StarPowerActivationType } from "./yarg/instrumentEnums.js";
import { InstrumentDifficulty } from "./yarg/chart/tracks/instrumentDifficulty.js";
import { setDrumActivationFlags } from "./yarg/chart/tracks/instrumentDifficultyExtensions.js";
import { EnginePreset } from "./yarg/game/presets/enginePreset.js";
import { GameInput } from "./yarg/input/gameInput.js";
import { GuitarAction, DrumsAction } from "./yarg/input/inputActions.js";
import { YargFiveFretGuitarEngine } from "./yarg/engine/guitar/engines/yargFiveFretGuitarEngine.js";
import { YargDrumsEngine } from "./yarg/engine/drums/engines/yargDrumsEngine.js";
import { DrumMode } from "./yarg/engine/drums/drumsEngineParameters.js";
import { GuitarEngine } from "./yarg/engine/guitar/guitarEngine.js";
import { FiveFretGuitarFret, GuitarNoteType } from "./yarg/chart/notes/guitarNote.js";
import { FourLaneDrumPad, DrumNoteType } from "./yarg/chart/notes/drumNote.js";

// ---------------------------------------------------------------------------------------------------------------
// Constants (the game's, see docs: SPEC "How the game drives the engine")

const GUITAR_STARS = [0.06, 0.12, 0.2, 0.47, 0.78, 1.15];
const BASS_STARS = [0.05, 0.1, 0.19, 0.47, 0.78, 1.15];
const DRUM_STARS = [0.06, 0.12, 0.2, 0.45, 0.75, 1.09];
const SOLO_STARS = [0.05, 0.1, 0.2, 0.35, 0.65, 0.95];
const UINT_MAX = 4294967295;

/** How long a drum lane stays lit after a pad input (engine seconds). */
export const DRUM_PULSE_SECONDS = 0.12;
/** Notes this far ahead of the engine time are checked for state the events did not report (auto hits). */
const SWEEP_AHEAD_SECONDS = 1.0;

export { GUITAR_ACTIONS, DRUM_ACTIONS };

const GUITAR_ACTION_MAP = Object.freeze({
  green: GuitarAction.Fret1,
  red: GuitarAction.Fret2,
  yellow: GuitarAction.Fret3,
  blue: GuitarAction.Fret4,
  orange: GuitarAction.Fret5,
  strumUp: GuitarAction.StrumUp,
  strumDown: GuitarAction.StrumDown,
  starPower: GuitarAction.StarPower,
  whammy: GuitarAction.Whammy,
});

const DRUM_ACTION_MAP = Object.freeze({
  kick: DrumsAction.Kick,
  kick2: DrumsAction.Kick,
  red: DrumsAction.RedDrum,
  yellowTom: DrumsAction.YellowDrum,
  blueTom: DrumsAction.BlueDrum,
  greenTom: DrumsAction.GreenDrum,
  yellowCymbal: DrumsAction.YellowCymbal,
  blueCymbal: DrumsAction.BlueCymbal,
  greenCymbal: DrumsAction.GreenCymbal,
});

const PREVIEW_FRET_BIT = Object.freeze({ green: 1, red: 2, yellow: 4, blue: 8, orange: 16 });

// DrumsAction number -> highway lane (0..3) or "kick"
const DRUM_ACTION_LANE = new Map([
  [DrumsAction.RedDrum, 0], [DrumsAction.YellowDrum, 1], [DrumsAction.BlueDrum, 2], [DrumsAction.GreenDrum, 3],
  [DrumsAction.YellowCymbal, 1], [DrumsAction.BlueCymbal, 2], [DrumsAction.GreenCymbal, 3],
  [DrumsAction.Kick, "kick"],
]);

const DIFFICULTIES = Object.freeze({
  easy: Difficulty.Easy,
  medium: Difficulty.Medium,
  hard: Difficulty.Hard,
  expert: Difficulty.Expert,
  expertPlus: Difficulty.ExpertPlus,
});

export class PlayError extends Error {
  constructor(code, message, detail = null, cause = undefined) {
    super(message || code);
    this.name = "PlayError";
    this.code = code;
    this.detail = detail;
    if (cause !== undefined) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------------------------------------------

function padLane(pad) {
  switch (pad) {
    case FourLaneDrumPad.Kick: return "kick";
    case FourLaneDrumPad.RedDrum: return 0;
    case FourLaneDrumPad.YellowDrum: case FourLaneDrumPad.YellowCymbal: return 1;
    case FourLaneDrumPad.BlueDrum: case FourLaneDrumPad.BlueCymbal: return 2;
    case FourLaneDrumPad.GreenDrum: case FourLaneDrumPad.GreenCymbal: return 3;
    default: return null; // wildcard: nothing to draw
  }
}
const padIsCymbal = (pad) => pad === FourLaneDrumPad.YellowCymbal || pad === FourLaneDrumPad.BlueCymbal || pad === FourLaneDrumPad.GreenCymbal;
const DYNAMICS = ["neutral", "ghost", "accent"];

function hasNotes(track, id) {
  return track.hasDifficulty(id) && track.getDifficulty(id).notes.length > 0;
}

function difficultyKeys(track) {
  const out = [];
  for (const [key, value] of Object.entries(DIFFICULTIES)) if (hasNotes(track, value)) out.push(key);
  return out;
}

// One render note per YARG chord. `link` is the static part; `play` the live part.
function buildRenderNote(parent, index, drums) {
  const all = Array.from(parent.allNotes);
  const note = {
    index,
    tick: parent.tick,
    time: parent.time,
    endTime: parent.time,
    sustain: 0,
    frets: [],
    open: false,
    kind: "strum",
    hopo: false,
    tap: false,
    force: false,
    star: false,
    starStart: false,
    starEnd: false,
    solo: false,
    lanePhrase: null,
    yargIndex: index,
    judged: false,
    result: null,
    visualHeld: false,
    sustainDropped: false,
    play: null,
  };
  let endTime = parent.time;
  let sustain = 0;
  for (const n of all) {
    note.star = note.star || n.isStarPower;
    note.starStart = note.starStart || n.isStarPowerStart;
    note.starEnd = note.starEnd || n.isStarPowerEnd;
    note.solo = note.solo || n.isSolo;
    if (n.isTremolo) note.lanePhrase = "tremolo";
    else if (n.isTrill) note.lanePhrase = "trill";
    if (n.tickLength > sustain) sustain = n.tickLength;
    if (n.timeEnd > endTime) endTime = n.timeEnd;
  }
  if (!drums) {
    for (const n of all) {
      if (n.fret === FiveFretGuitarFret.Open) note.open = true;
      else if (n.fret >= FiveFretGuitarFret.Green && n.fret <= FiveFretGuitarFret.Orange) note.frets.push(n.fret - 1);
    }
    note.frets.sort((a, b) => a - b);
    note.kind = parent.type === GuitarNoteType.Tap ? "tap" : parent.type === GuitarNoteType.Hopo ? "hopo" : "strum";
    note.hopo = note.kind === "hopo";
    note.tap = note.kind === "tap";
    note.sustain = sustain;
    note.endTime = sustain > 0 ? endTime : parent.time;
    note.play = { state: "pending", hitTime: null, sustain: "none", auto: false, padsHit: 0, padCount: 1, pads: null };
  } else {
    note.kick = false;
    note.doubleKick = false;
    note.cymbals = [];
    note.activator = false;
    note.pads = [];
    const playPads = [];
    all.forEach((n, i) => {
      const lane = padLane(n.pad);
      const cymbal = padIsCymbal(n.pad);
      const kick = lane === "kick";
      note.pads.push({ lane, cymbal, kick, doubleKick: kick && n.isDoubleKick, dynamic: DYNAMICS[n.type] ?? "neutral", child: i === 0 ? -1 : i - 1 });
      playPads.push({ state: "pending", hitTime: null, velocity: null });
      if (kick) { note.kick = true; note.doubleKick = note.doubleKick || n.isDoubleKick; }
      else if (lane !== null) {
        if (!note.frets.includes(lane)) note.frets.push(lane);
        if (cymbal && !note.cymbals.includes(lane)) note.cymbals.push(lane);
      }
      if (n.isStarPowerActivator) note.activator = true;
      if (n.isKickLane) note.lanePhrase = "kick";
    });
    note.frets.sort((a, b) => a - b);
    note.cymbals.sort((a, b) => a - b);
    note.play = { state: "pending", hitTime: null, sustain: "none", auto: false, padsHit: 0, padCount: all.length, pads: playPads };
  }
  return note;
}

function resetRenderNote(note, state) {
  const p = note.play;
  p.state = state;
  p.hitTime = null;
  p.sustain = "none";
  p.auto = false;
  p.padsHit = 0;
  if (p.pads) for (const pad of p.pads) { pad.state = "pending"; pad.hitTime = null; pad.velocity = null; }
  note.judged = state !== "pending";
  note.result = null;
  note.visualHeld = false;
  note.sustainDropped = false;
  note._sustainActive = 0;
  note._sustainDropped = false;
}

// ---------------------------------------------------------------------------------------------------------------

class PlaySession {
  constructor(options) {
    const { chartText, iniText = null, part, difficulty, proDrums = true, songSpeed = 1 } = options || {};
    if (typeof chartText !== "string" && !(chartText instanceof Uint8Array)) throw new PlayError("bad-options", "chartText is required", { field: "chartText" });
    if (part !== "guitar" && part !== "bass" && part !== "drums") throw new PlayError("bad-options", "unknown part", { field: "part", value: part });
    if (!Object.prototype.hasOwnProperty.call(DIFFICULTIES, difficulty)) throw new PlayError("bad-options", "unknown difficulty", { field: "difficulty", value: difficulty });

    this.part = part;
    this.difficulty = difficulty;
    this.proDrums = part === "drums" ? proDrums !== false : false;
    this.songSpeed = Number.isFinite(Number(songSpeed)) && Number(songSpeed) > 0 ? Number(songSpeed) : 1;
    this._drums = part === "drums";

    let loaded;
    try {
      loaded = loadSongChart(typeof chartText === "string" ? { chartText, iniText } : { chartBytes: chartText, iniText });
    } catch (error) {
      throw new PlayError("chart-load-failed", "chart could not be loaded", null, error);
    }
    this._chart = loaded.songChart;
    this._instrument = this._drums
      ? (this.proDrums ? Instrument.ProDrums : Instrument.FourLaneDrums)
      : (part === "bass" ? Instrument.FiveFretBass : Instrument.FiveFretGuitar);
    this._difficultyId = DIFFICULTIES[difficulty];
    this._track = this._drums ? this._chart.getDrumsTrack(this._instrument) : this._chart.getFiveFretTrack(this._instrument);
    if (!hasNotes(this._track, this._difficultyId)) {
      throw new PlayError("difficulty-missing", "chart has no such difficulty", { part, difficulty, available: difficultyKeys(this._track) });
    }

    const first = this._freshDifficulty();
    this.notes = first.notes.map((parent, i) => buildRenderNote(parent, i, this._drums));
    for (const note of this.notes) resetRenderNote(note, "pending");

    this._listeners = new Map();
    this._engine = null;
    this._yargNotes = [];
    this._info = new Map();
    this._offset = 0;
    this._sweepFrom = 0;
    this._lastInputs = new Map();
    this._resumeInputs = new Map();
    this._previewMask = 0;
    this._pulseUntil = [0, 0, 0, 0];
    this._kickUntil = 0;
    this._missCount = 0;
    this._overCount = 0;
    this._finishedSent = false;
    this._handlerErrorLogged = false;
    this.state = "idle";
    this.startTime = 0;
    this.startTick = 0;
    this.practice = false;
    this._stats = {
      combo: 0, maxCombo: 0, multiplier: 1, maxMultiplier: 4, score: 0, stars: 0, notesHit: 0, notesMissed: 0, totalNotes: 0,
      overstrums: 0, overhits: 0, percent: 0, finished: false,
      starPower: { amount: 0, active: false, ready: false },
      soloActive: false, soloNotesHit: 0, soloTotal: 0,
    };
    this.heldLanes = { lanes: this._drums ? [false, false, false, false] : [false, false, false, false, false], kick: false, open: !this._drums, mask: 0 };
  }

  get engine() { return this._engine; }

  // Refreshed whenever it is read, so it is cheap to poll every frame and never allocates.
  get stats() { return this._refreshStats(); }

  yargNote(note, child = -1) {
    const parent = this._yargNotes[note.yargIndex - this._offset];
    if (!parent) return null;
    return child < 0 ? parent : (parent.childNotes[child] ?? null);
  }

  // A fresh clone of the difficulty with the game-layer flags (the game clones the track at every start).
  _freshDifficulty() {
    const diff = this._track.getDifficulty(this._difficultyId).clone();
    if (this._drums) setDrumActivationFlags(diff, this._spActivation ?? StarPowerActivationType.RightmostNote);
    return diff;
  }

  _createEngine(diff) {
    const sync = this._chart.syncTrack;
    if (this._drums) {
      const mode = this.proDrums ? DrumMode.ProFourLane : DrumMode.NonProFourLane;
      const params = EnginePreset.Default.drums.create(DRUM_STARS, SOLO_STARS, mode);
      return new YargDrumsEngine(diff, sync, params, false, false);
    }
    const isBass = this.part === "bass";
    const params = EnginePreset.Default.fiveFretGuitar.create(isBass ? BASS_STARS : GUITAR_STARS, SOLO_STARS, isBass);
    return new YargFiveFretGuitarEngine(diff, sync, params, false);
  }

  // ---- start ----------------------------------------------------------------------------------------------

  start(chartTime = 0, options = {}) {
    if (this.state === "disposed") throw new PlayError("disposed", "session is disposed");
    const time = Number.isFinite(Number(chartTime)) ? Number(chartTime) : 0;
    this._detach();
    // test hooks (parity runs): the activation rule and the band multiplier the game's EngineManager applies
    this._spActivation = options.starPowerActivation;
    this._bandMultiplier = options.bandMultiplier !== false;
    this._starCount = 0;
    const endTick = Number.isFinite(options.endTick) ? options.endTick : UINT_MAX;

    const full = this._freshDifficulty();
    const fullNotes = full.notes;
    let diff = full;
    let offset = 0;
    let practice = false;
    const forced = options && typeof options.practice === "boolean" ? options.practice : null;
    if (fullNotes.length > 0 && (forced === null ? time > fullNotes[0].time : forced)) {
      let idx = fullNotes.findIndex((n) => n.time >= time);
      if (idx < 0) idx = fullNotes.length - 1;
      const startTick = fullNotes[idx].tick;
      const list = fullNotes.filter((n) => n.tick >= startTick && n.tick < endTick);
      offset = fullNotes.indexOf(list[0]);
      diff = new InstrumentDifficulty(full.instrument, full.difficulty, list, full.phrases, full.textEvents, full.rangeShiftEvents);
      practice = true;
      this.startTick = startTick;
    } else {
      this.startTick = fullNotes.length > 0 ? fullNotes[0].tick : 0;
    }

    const engine = this._createEngine(diff);
    this._yargNotes = diff.notes;
    this._offset = offset;
    this._info = new Map();
    diff.notes.forEach((parent, j) => {
      this._info.set(parent, { r: this.notes[offset + j], pad: 0, child: -1 });
      const kids = parent.childNotes;
      for (let k = 0; k < kids.length; k++) this._info.set(kids[k], { r: this.notes[offset + j], pad: k + 1, child: k });
    });

    this._wire(engine);
    engine.setSpeed(practice ? (this.songSpeed >= 1 ? this.songSpeed : 1) : this.songSpeed);
    if (practice) {
      engine.reset(true);
      if (diff.notes.length > 0) {
        diff.notes[0].overridePreviousNote();
        diff.notes[diff.notes.length - 1].overrideNextNote();
      }
    }

    this._engine = engine;
    this.practice = practice;
    this.startTime = time;
    this._sweepFrom = offset;
    for (let i = 0; i < this.notes.length; i++) resetRenderNote(this.notes[i], i < offset || i >= offset + diff.notes.length ? "skipped" : "pending");
    this._lastInputs.clear();
    this._resumeInputs.clear();
    this._pulseUntil.fill(0);
    this._kickUntil = 0;
    this._previewMask = 0;
    this._missCount = 0;
    this._overCount = 0;
    this._finishedSent = false;
    this.state = "playing";
    this._syncHeld(time);
  }

  _detach() {
    const engine = this._engine;
    if (!engine) return;
    for (const key of Object.keys(engine)) if (/^on[A-Z]/.test(key)) engine[key] = null;
    this._engine = null;
  }

  // ---- engine events -------------------------------------------------------------------------------------

  _wire(engine) {
    const guard = (fn) => (...args) => {
      try { fn(...args); } catch (error) {
        if (!this._handlerErrorLogged) { this._handlerErrorLogged = true; console.error("[play] session handler error (continuing):", error); }
      }
    };
    const T = () => engine.currentTime;
    engine.onNoteHit = guard((_i, n) => this._noteResolved(n, true, false));
    engine.onNoteMissed = guard((_i, n) => this._noteResolved(n, false, false));
    engine.onSustainStart = guard((n) => this._sustain(n, true, false));
    engine.onSustainEnd = guard((n, _t, finished) => this._sustain(n, false, finished));
    engine.onStarPowerStatus = guard((active) => {
      // the game's EngineManager keeps the band multiplier: 2x per player with star power active
      if (this._bandMultiplier) {
        this._starCount = Math.max(0, this._starCount + (active ? 1 : -1));
        engine.updateBandMultiplier(Math.max(this._starCount * 2, 1));
      }
      this._emit("starPower", { active, time: T() });
    });
    engine.onStarPowerReady = guard(() => this._emit("starPowerReady", { time: T() }));
    engine.onStarPowerPhraseHit = guard((n) => this._emit("starPowerPhraseHit", { note: this._info.get(n)?.r ?? null, time: T() }));
    engine.onStarPowerPhraseMissed = guard((n) => this._emit("starPowerPhraseMissed", { note: this._info.get(n)?.r ?? null, time: T() }));
    engine.onSoloStart = guard((solo) => this._emit("soloStart", { solo, time: T() }));
    engine.onSoloEnd = guard((solo) => this._emit("soloEnd", { solo, notesHit: solo.notesHit, noteCount: solo.noteCount, bonus: solo.soloBonus, time: T() }));
    engine.onComboReset = guard(() => this._emit("comboReset", { time: T() }));
    if (this._drums) {
      engine.onOverhit = guard(() => {
        this._overCount++;
        const lane = DRUM_ACTION_LANE.get(engine.action) ?? null;
        this._emit("overhit", { lane, time: T() });
      });
      engine.onPadHit = guard((action, hit, _bonus, _overLane, _type, velocity) => {
        this._emit("padHit", { action, lane: DRUM_ACTION_LANE.get(action) ?? null, hit, overhit: !hit, velocity, time: T() });
      });
    } else {
      engine.onOverstrum = guard(() => {
        this._overCount++;
        this._emit("overstrum", { time: T() });
      });
    }
  }

  _noteResolved(yarg, hit, auto) {
    const info = this._info.get(yarg);
    if (!info) return;
    const r = info.r;
    const p = r.play;
    const time = this._engine.currentTime;
    if (this._drums) {
      const padState = p.pads[info.pad];
      if (padState.state !== "pending") return;
      padState.state = hit ? "hit" : "missed";
      padState.hitTime = hit ? time : null;
      padState.velocity = hit ? (yarg.hitVelocity ?? null) : null;
      if (hit) { p.padsHit++; p.hitTime = time; }
      let pending = 0;
      let missed = 0;
      for (const pad of p.pads) { if (pad.state === "pending") pending++; else if (pad.state === "missed") missed++; }
      if (pending === 0) p.state = missed > 0 ? "missed" : "hit";
      if (auto) p.auto = true;
    } else {
      if (p.state !== "pending") return;
      p.state = hit ? "hit" : "missed";
      p.hitTime = hit ? time : null;
      if (hit) p.padsHit = 1;
    }
    if (!hit) this._missCount++;
    r.judged = p.state !== "pending";
    r.result = p.state === "hit" ? "hit" : p.state === "missed" ? "missed" : null;
    if (auto) return;
    const pad = this._drums ? r.pads[info.pad] : null;
    if (hit) this._emit("hit", { note: r, pad, lane: pad ? pad.lane : null, time, velocity: this._drums ? (yarg.hitVelocity ?? null) : null });
    else this._emit("miss", { note: r, pad, lane: pad ? pad.lane : null, time });
  }

  _sustain(yarg, started, finished) {
    const info = this._info.get(yarg.parentOrSelf) ?? this._info.get(yarg);
    if (!info) return;
    const r = info.r;
    const p = r.play;
    const time = this._engine.currentTime;
    if (started) {
      r._sustainActive = (r._sustainActive || 0) + 1;
      p.sustain = "held";
      r.visualHeld = true;
      this._emit("sustainStart", { note: r, time });
    } else {
      r._sustainActive = Math.max(0, (r._sustainActive || 0) - 1);
      if (!finished) r._sustainDropped = true;
      if (r._sustainActive === 0) {
        p.sustain = r._sustainDropped ? "dropped" : "done";
        r.visualHeld = false;
        r.sustainDropped = r._sustainDropped;
      }
      this._emit("sustainEnd", { note: r, finished, time });
    }
  }

  // State the events do not report (drum activator skips resolve a note without onNoteHit) and the finish check.
  _sweep() {
    const engine = this._engine;
    if (!engine) return;
    const limit = engine.currentTime + SWEEP_AHEAD_SECONDS;
    let advance = true;
    const end = this._offset + this._yargNotes.length;
    for (let i = this._sweepFrom; i < end; i++) {
      const r = this.notes[i];
      if (r.time > limit) break;
      const p = r.play;
      if (p.state === "pending") {
        const parent = this._yargNotes[i - this._offset];
        if (this._drums) {
          let n = 0;
          for (const yarg of parent.allNotes) {
            const state = p.pads[n++].state;
            if (state !== "pending") continue;
            if (yarg.wasHit) this._noteResolved(yarg, true, true);
            else if (yarg.wasMissed) this._noteResolved(yarg, false, false);
          }
        } else if (parent.wasHit) this._noteResolved(parent, true, true);
        else if (parent.wasMissed) this._noteResolved(parent, false, false);
      }
      if (advance) {
        if (p.state !== "pending" && p.sustain !== "held") this._sweepFrom = i + 1;
        else advance = false;
      }
    }
    if (!this._finishedSent && this._sweepFrom >= end && engine.activeSustains.count === 0) {
      this._finishedSent = true;
      this._emit("finished", { time: engine.currentTime });
    }
  }

  // ---- inputs --------------------------------------------------------------------------------------------

  queueInput(action, value, chartTime) {
    if (this.state === "disposed") return false;
    const map = this._drums ? DRUM_ACTION_MAP : GUITAR_ACTION_MAP;
    if (!Object.prototype.hasOwnProperty.call(map, action)) return false;
    const input = this._makeInput(action, value, chartTime);
    if (this.state === "idle") return false;
    if (this.state === "paused") {
      // BasePlayer.OnGameInput while paused: drums ignore, guitar remembers button changes for the resume.
      if (this._drums) return false;
      const last = this._lastInputs.get(input.action);
      if (last !== undefined) {
        if (last.button !== input.button) this._resumeInputs.set(input.action, input);
        else this._resumeInputs.delete(input.action);
      }
      return false;
    }
    this._feed(input, action);
    return true;
  }

  // Before the run reaches its start (the song's lead-in): the strike line answers the player, nothing is judged
  // and the engine hears nothing. Call previewFrame(chartTime) every frame while it lasts.
  previewInput(action, value, chartTime) {
    if (this.state !== "playing" && this.state !== "paused") return;
    if (this._drums) {
      if (Object.prototype.hasOwnProperty.call(DRUM_ACTION_MAP, action)) this._drumPulse(this._makeInput(action, value, chartTime));
      return;
    }
    const bit = PREVIEW_FRET_BIT[action];
    if (bit === undefined) return;
    this._previewMask = value ? this._previewMask | bit : this._previewMask & ~bit;
  }

  previewFrame(chartTime) {
    if (this._drums) { this._syncHeld(chartTime); return; }
    const held = this.heldLanes;
    const m = this._previewMask;
    for (let i = 0; i < 5; i++) held.lanes[i] = (m & (1 << i)) !== 0;
    held.open = m === 0;
    held.kick = false;
    held.mask = m;
  }

  // The run has reached its start: frets still held from the lead-in count from this moment (guitar and bass).
  holdFrets(isDown, chartTime) {
    this._previewMask = 0;
    if (this._drums || this.state !== "playing") return;
    for (const action of Object.keys(PREVIEW_FRET_BIT)) if (isDown(action)) this.queueInput(action, true, chartTime);
  }

  _makeInput(action, value, chartTime) {
    if (this._drums) {
      const velocity = value === true ? 1 : value === false || value == null ? 0 : Math.max(0, Math.min(1, Number(value) || 0));
      return GameInput.createAxis(chartTime, DRUM_ACTION_MAP[action], velocity);
    }
    if (action === "whammy") {
      const axis = value === true ? 1 : value === false || value == null ? 0 : Math.max(0, Math.min(1, Number(value) || 0));
      return GameInput.createAxis(chartTime, GuitarAction.Whammy, axis);
    }
    const on = typeof value === "number" ? value !== 0 : Boolean(value);
    return GameInput.createButton(chartTime, GUITAR_ACTION_MAP[action], on);
  }

  _feed(input, action) {
    this._lastInputs.set(input.action, input);
    this._engine.queueInput(input);
    if (this._drums) this._drumPulse(input);
    else this._syncHeld(input.time);
    this._sweep();
  }

  _drumPulse(input) {
    const lane = DRUM_ACTION_LANE.get(input.action);
    const on = input.axis > 0;
    const until = on ? input.time + DRUM_PULSE_SECONDS : 0;
    if (lane === "kick") this._kickUntil = until;
    else if (lane !== undefined) this._pulseUntil[lane] = until;
    this._syncHeld(input.time);
  }

  _syncHeld(time) {
    const held = this.heldLanes;
    if (this._drums) {
      let mask = 0;
      for (let i = 0; i < 4; i++) {
        const on = time < this._pulseUntil[i];
        held.lanes[i] = on;
        if (on) mask |= 1 << i;
      }
      held.kick = time < this._kickUntil;
      held.open = false;
      held.mask = mask | (held.kick ? 16 : 0);
    } else {
      const m = this._engine ? this._engine.effectiveButtonMask : GuitarEngine.OPEN_MASK;
      for (let i = 0; i < 5; i++) held.lanes[i] = (m & (1 << i)) !== 0;
      held.open = (m & GuitarEngine.OPEN_MASK) !== 0;
      held.kick = false;
      held.mask = m & 31;
    }
  }

  // ---- frame, pause --------------------------------------------------------------------------------------

  update(chartTime) {
    if (this.state !== "playing") return;
    this._engine.update(chartTime);
    this._syncHeld(chartTime);
    this._sweep();
  }

  pause() {
    if (this.state === "playing") this.state = "paused";
  }

  resume(chartTime) {
    if (this.state !== "paused") return;
    this.state = "playing";
    if (!this._drums) {
      for (const original of this._resumeInputs.values()) {
        const input = new GameInput(chartTime, original.action, original.integer);
        this._feed(input, null);
      }
    }
    this._resumeInputs.clear();
  }

  // ---- stats ---------------------------------------------------------------------------------------------

  _refreshStats() {
    const s = this._stats;
    const engine = this._engine;
    if (!engine) return s;
    const e = engine.engineStats;
    s.combo = e.combo;
    s.maxCombo = e.maxCombo;
    s.multiplier = e.scoreMultiplier;
    s.maxMultiplier = engine.baseParameters.maxMultiplier;
    s.score = e.totalScore;
    s.stars = e.stars;
    s.notesHit = e.notesHit;
    s.notesMissed = this._missCount;
    s.totalNotes = e.totalNotes;
    s.percent = e.totalNotes > 0 ? e.notesHit / e.totalNotes : 0;
    s.overstrums = this._drums ? 0 : this._overCount;
    s.overhits = this._drums ? this._overCount : 0;
    s.finished = this._finishedSent;
    const sp = s.starPower;
    sp.active = e.isStarPowerActive;
    sp.ready = engine.canStarPowerActivate;
    sp.amount = Math.max(0, Math.min(1, engine.getStarPowerBarAmount()));
    s.soloActive = Boolean(engine.isSoloActive);
    const solo = s.soloActive ? engine.solos[engine.currentSoloIndex] : null;
    s.soloNotesHit = solo ? solo.notesHit : 0;
    s.soloTotal = solo ? solo.noteCount : 0;
    return s;
  }

  // ---- events --------------------------------------------------------------------------------------------

  on(event, fn) {
    let list = this._listeners.get(event);
    if (!list) this._listeners.set(event, (list = []));
    list.push(fn);
    return () => {
      const l = this._listeners.get(event);
      const i = l ? l.indexOf(fn) : -1;
      if (i >= 0) l.splice(i, 1);
    };
  }

  _emit(event, payload) {
    const list = this._listeners.get(event);
    if (!list || list.length === 0) return;
    for (const fn of list.slice()) {
      try { fn(payload); } catch (error) {
        if (!this._handlerErrorLogged) { this._handlerErrorLogged = true; console.error("[play] event listener error (continuing):", error); }
      }
    }
  }

  dispose() {
    this._detach();
    this._listeners.clear();
    this.state = "disposed";
  }
}

export function createPlaySession(options) {
  return new PlaySession(options);
}
