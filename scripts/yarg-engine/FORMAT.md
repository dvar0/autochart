# Reference output format

`runCs.cjs` drives YARG.Core's real gameplay engines (five-fret guitar and bass, four-lane drums in Pro and
non-Pro mode) headlessly, with scripted inputs and frame times, and writes everything that happens as
deterministic JSON. A JavaScript port is checked by running the same case and comparing its output with the
reference. This file describes the format well enough to write that port without reading the C# harness.

Reference build: YARG.Core nightly at commit `e2d44e8d` (the checkout the harness was developed against; the build
hashes the commit, so a different Core rebuilds the harness). Outputs are byte-identical across runs.

The JavaScript port this format is checked against is `src/lib/play/yarg/` (play mode's session is
`src/lib/play/session.js`). Run the parity check with `npm run test:yarg-engine`: it runs these cases and
fuzz batches through both the reference harness and the port on the same charts, inputs and frame times, and
`--gate` fails unless every coverage counter was reached.

- [1. Running it](#1-running-it)
- [2. Case files](#2-case-files)
- [3. What the harness does, in order](#3-what-the-harness-does-in-order)
- [4. GameInput mapping](#4-gameinput-mapping)
- [5. Play output](#5-play-output)
- [6. Value conventions](#6-value-conventions)
- [7. Events](#7-events)
- [8. Chart-only output](#8-chart-only-output)
- [9. Things to know](#9-things-to-know)
- [10. Reference tables](#10-reference-tables) (generated from the Core types; every key you can see in an output)

## 1. Running it

```
node scripts/yarg-engine/runCs.cjs <case.json | dir-of-cases> <outDir> [--core <YARG.Core checkout>]
node scripts/yarg-engine/runCs.cjs --charts <listFile | songDir | corpusRoot>... <outDir>
        [--instruments FiveFretGuitar,FiveFretBass,ProDrums,FourLaneDrums] [--difficulties Easy,Medium,Hard,Expert,ExpertPlus]
        [--limit N] [--no-notes] [--strict] [--vocals] [--core <path>]
node scripts/yarg-engine/runCs.cjs --describe [outFile.md]       # prints the tables of section 10
```

The Core is `--core`, else `$AUTOCHART_YARG_CORE_PATH`, else `~/.local/share/autochart-tools/YARG.Core-nightly`.
The release verifier (`scripts/release-verify.cjs`) resolves the engine checkout from
`$AUTOCHART_YARG_ENGINE_CORE_PATH`, else the same default location, and passes it as
`AUTOCHART_YARG_CORE_PATH` to the notes.mid and engine parity gates; the scanner gate uses
`AUTOCHART_YARG_CORE_PATH` directly.
The harness project is generated outside the repo (`$AUTOCHART_YARG_ENGINE_BUILD`, default
`<tmpdir>/autochart-yarg-engine-harness`), rebuilt only when the sources or the Core commit change, and the DLL is run
directly. The exit code is non-zero when a case cannot run or the engine throws (play), or when the arguments are bad;
chart-only mode exits 0 with per-song errors listed in `index.json`, unless `--strict`.

Play mode writes one `<case id>.json` per case (id characters other than `A-Za-z0-9._-` become `_`).
`fixtures/` holds three small original songs and `fixtures/cases/*.json` (regenerate with
`node scripts/yarg-engine/fixtures/make-cases.cjs`).

## 2. Case files

```json
{
  "id": "guitar-perfect",
  "songDir": "../guitar-basic",
  "instrument": "FiveFretGuitar",
  "difficulty": "Expert",
  "songSpeed": 1.0,
  "practice": { "startTick": 1920, "endTick": 3360 },
  "frames": { "start": 0, "end": 14.5, "dt": 0.016 },
  "inputs": [ { "t": 1.0, "a": 0, "v": true }, { "t": 1.0, "a": 7, "v": true, "arrive": 1.05 } ],
  "output": { "chart": true, "events": true, "frames": true },
  "emulateEngineManager": true,
  "starPowerActivation": "RightmostNote"
}
```

| key | meaning |
|---|---|
| `id` | output file name and `case.id` (default: the case file name) |
| `songDir` | song folder (needs `notes.chart` or `notes.mid`, `song.ini`, and an audio file the scanner accepts); relative paths are relative to the case file |
| `instrument` | `FiveFretGuitar`, `FiveFretBass`, `ProDrums` or `FourLaneDrums` |
| `difficulty` | `Easy`, `Medium`, `Hard`, `Expert` or `ExpertPlus`. Guitar and bass have no ExpertPlus (YARG throws `KeyNotFoundException`, the case fails); drums do |
| `songSpeed` | engine song speed (default 1). Passed to `engine.SetSpeed`; the practice rule is in section 3 |
| `practice` | optional `{startTick, endTick}`; notes with `startTick <= tick < endTick` are played (`endTick` default: no end) |
| `frames` | either an explicit array of engine times in seconds, or `{start, end, dt}`: times `start + i*dt` (computed by multiplication, not accumulation) while `<= end` |
| `inputs` | list of `{t, a, v, arrive?}`: input time `t` (seconds, song time), action `a` (section 4), value `v` (bool, or a number for axes), and optional `arrive`: the time the input reaches the engine (default `t`). `arrive > t` models polling latency |
| `output` | switches (default all true) for the `chart`, `events` and `frames` blocks |
| `emulateEngineManager` | see section 3, step 7 |
| `starPowerActivation` | drums only: `RightmostNote` (default, the game's default) or `AllNotes`; see section 3, step 4 |

## 3. What the harness does, in order

The harness reproduces what the game's players (`FiveFretGuitarPlayer`, `DrumsPlayer`, `TrackPlayer`) do around the
engine. Nothing else from the game layer is modelled.

1. **Load.** The song folder is scanned with YARG's own scanner and its chart loaded with `SongEntry.LoadChart()`
   (default `ParseSettings` derived from `song.ini`; `chart.settings` shows what was used).
2. **Track and difficulty.** `chart.GetFiveFretTrack(instrument)` / `GetDrumsTrack(instrument)`, `.Clone()`, then
   `GetDifficulty(difficulty)`. No player modifiers are applied (no OpensToGreens and so on).
3. **Engine parameters** come from `EnginePreset.Default` exactly as the players pass them:
   - guitar: `FiveFretGuitar.Create(starThresholds, soloBonusThresholds, isBass)`, star thresholds
     `[0.06,0.12,0.2,0.47,0.78,1.15]` (bass `[0.05,0.1,0.19,0.47,0.78,1.15]`);
   - drums: `Drums.Create(starThresholds, soloBonusThresholds, mode)` with star thresholds
     `[0.06,0.12,0.2,0.45,0.75,1.09]`, mode `ProFourLane` for `ProDrums`, `NonProFourLane` for `FourLaneDrums`;
   - solo bonus thresholds `[0.05,0.1,0.2,0.35,0.65,0.95]` for all.
   The resulting parameters are dumped as `parameters` (section 5).
4. **Drums only: activation notes.** `difficulty.SetDrumActivationFlags(starPowerActivation)` marks the last note
   (rightmost pad of its chord, or every note of it with `AllNotes`) of each drum-fill phrase as a Star Power activator.
   Without this call the engine never activates Star Power on drums (YARG.Core only auto-generates fills for charts
   that have none). The flags appear in the dumped notes (`drumFlags`).
5. **Engine:** `new YargFiveFretGuitarEngine(notes, syncTrack, params, isBot: false)` or
   `new YargDrumsEngine(notes, syncTrack, params, isBot: false, isElite: false)`.
6. **Speed and practice.** `engine.SetSpeed(s)` with `s = songSpeed`. For a practice case: `s = max(songSpeed, 1)`
   (`TrackPlayer.SetPracticeSection` clamps practice speed to at least 1; the case reports `engineSongSpeed`), the
   engine gets only the filtered notes (same phrases/text events as the full difficulty), then `engine.Reset(true)`,
   `notes[0].OverridePreviousNote()` and `notes[last].OverrideNextNote()` (when there is at least one note).
   `case.engineNoteOffset` is the index of the first practice note in the full difficulty.
7. **`emulateEngineManager`** (opt-in): in the game, `EngineManager` owns the band multiplier. When true the
   harness does, on every `OnStarPowerStatus(active)`: `count += active ? 1 : -1` (clamped at 0) and
   `engine.UpdateBandMultiplier(max(count * 2, 1))`. When false the bare engine's `bandMultiplier` stays 0
   and scores are computed with that. The fail meter, unison bonus and everything else of the game layer are not modelled.
8. **Frames.** For every time `ft` in `frames`, in order:
   a. every not yet queued input with `arrive <= ft` (array order, ascending index) is queued with
      `engine.QueueInput(ref input)`; inputs keep their own time `t`;
   b. `engine.Update(ft)`;
   c. if `output.frames`: the state is snapshotted and diffed (section 5).
   Inputs whose `arrive` is after the last frame stay unqueued and are listed in `unqueuedInputs`.
   If the engine throws, the frame loop stops, the exception goes to `error`, and the final state is still written.

## 4. GameInput mapping

An input is `{t, a, v}`. The harness builds `new GameInput(t, a, value)`.

Five-fret (guitar and bass), `a` is the `GuitarAction` number:

| a | action | value |
|---|---|---|
| 0, 1, 2, 3, 4 | Fret1..Fret5 (green, red, yellow, blue, orange) | bool: `true` press, `false` release (button) |
| 5 | Fret6 | bool (not used by the five-fret engine) |
| 6 | StrumUp | bool |
| 7 | StrumDown | bool (`true` is the strum; send `false` afterwards, as a controller would) |
| 8 | Whammy | number 0..1: the **axis** constructor `GameInput(t, 8, float)` |
| 9 | StarPower | bool (activation button) |
| 10..14 | Solo frets | bool |

A bool `v` uses the button constructor (`GameInput(t, a, bool)`; `Button` is true for `true`). A number `v` for a
button action is treated as `v != 0`. An open note is "no fret held" (the engine derives it).

Drums, `a` is the `DrumsAction` number. All drum inputs use the **axis** constructor with a float value; a hit is
`value > 0` and `0` is the release. A JSON bool maps to 1 or 0. The value is the hit velocity (accents and ghosts are
scored from it: ghost below 0.35, accent above 0.65).

| a | action | pad |
|---|---|---|
| 0 | Drum1 = RedDrum | red |
| 1 | Drum2 = YellowDrum | yellow tom |
| 2 | Drum3 = BlueDrum | blue tom |
| 3 | Drum4 = GreenDrum | green tom |
| 4 | Cymbal1 = YellowCymbal | yellow cymbal |
| 5 | Cymbal2 = BlueCymbal | blue cymbal |
| 6 | Cymbal3 = GreenCymbal | green cymbal |
| 7 | Kick | kick (both normal and 2x kick notes) |
| 13 | WildcardPad | wildcard (beginner/lane notes) |

In Pro mode a tom note needs a drum action and a cymbal note a cymbal action (a wrong type is an overhit); in
non-Pro (`FourLaneDrums`) the engine maps cymbal actions to the drum lane of the same colour, so either works.

## 5. Play output

Top-level keys, in this order: `format` (1), `case`, `parameters`, `chart`, `events`, `frames`, `unqueuedInputs`,
`final`, `error`. All objects have their keys in ordinal (code point) order except where noted.

- **`case`**: `id, instrument, difficulty, songSpeed, engineSongSpeed, practice ({startTick,endTick} or null),
  engineNoteOffset, emulateEngineManager, starPowerActivation (drums) or null, frameCount, inputCount`.
- **`parameters`**: the engine parameters object (guitar or drums table in section 10), including `hitWindow`.
- **`chart`** (absent with `output.chart=false`): `settings` (the loader settings and the `parseSettings` they give:
  `hopoThreshold`, `sustainCutoffThreshold`, `drumsType`, ...), `syncTrack`
  (`resolution, measureResolution, tempos, timeSignatures, beatlines, strongBeatlines`, elements in section 10),
  `availableDifficulties` (names of difficulties the instrument has), and `track`, the chosen difficulty *as the
  game's engine receives it* (after step 4): `instrument, difficulty, notes, phrases, textEvents, rangeShiftEvents`.
  `chart.track.notes` is the full difficulty even in practice cases.
- **`events`**: the engine callbacks in the order they fired, section 7. Each is
  `{n, frame, name, time, args}`: `n` counts from 0, `frame` is the frame index, `time` is `engine.CurrentTime` at the
  moment of the callback (inside `Update` this is the time of the input or scheduled update being processed, not
  necessarily the frame time), `args` is an array.
- **`frames`**: one object per frame: `{i, time, queued, eventCount, engine, stats}`.
  `queued` is `[{i: inputIndex, time: input.Time}]` for the inputs queued before that frame's `Update`;
  `eventCount` is the number of events fired so far (events `n < eventCount` happened up to and including this frame);
  `engine` and `stats` are **deltas at top-level key granularity**: they contain exactly those keys whose full value
  (compared as serialized JSON) differs from the previous frame's. Frame 0 is compared with an empty state, so it
  lists every key. To reconstruct a frame's full state, overlay the deltas from frame 0 up to it. A key whose
  value is a nested object or list is replaced as a whole, never merged.
  - `engine`: every instance field of the engine and its base classes (section 10, "engine state"), except the
    note list and delegates.
  - `stats`: every public field and property of the stats object (`GuitarStats` / `DrumsStats`, section 10).
- **`unqueuedInputs`**: indices of the inputs that never reached the engine (`arrive` after the last frame).
- **`final`**: `{stats, engine, notes}`: the full `stats` and `engine` states after the last frame (same keys as
  the deltas, all of them) and `notes`, every engine note (the practice list in practice cases) with its end state
  (`wasHit`, `wasMissed`, `sustainTicksHeld`, hit time and so on, the note table in section 10).
- **`error`**: `null`, or `{frame, type, message, stack}` when the engine threw during a frame.

### Note references

Everywhere a note appears in an event, an engine or stats value, it is its **index in the engine's note list**
(`0..n-1`, the practice-filtered list in practice cases). A child note (a chord member) is `{"note": parentIndex,
"child": childIndex}`. A note that is not in that list is the string `"outside"` (does not occur in normal play).
`nextNote`, `previousNote` and `parent` inside a dumped note are references in the same format (or `null`).
`final.notes[i].childNotes` holds the full child note objects; their own `parent` is the index `i`.

## 6. Value conventions

- **Key names.** Fields of the C# classes are dumped (all visibility levels, all base classes), keys sorted ordinally.
  The key is the C# field name with: auto-property backing fields `<X>k__BackingField` becoming `X`, then the first
  letter lowercased (`CurrentTime` and `<CurrentTime>k__BackingField` both give `currentTime`). A name that starts
  with `_` keeps it as is (`_flags`, `_scheduledUpdates`). When two fields of one object end up with the same key
  (a base class and a subclass both have `Foo`) every one of them gets `$DeclaringClass` appended
  (`foo$BaseEngine`). Stats use public fields and properties instead (`DumpPublic`), same casing rule.
  The tables in section 10 list the JS key next to the C# member it comes from, for every type.
- **Numbers.** Integers are JSON numbers. `float` and `double` are written as the shortest string that round-trips a
  64-bit double (C# `"R"`); floats are first widened to double (so `0.06f` is `0.05999999865889549`). Non-finite
  values are the strings `"NaN"`, `"Infinity"`, `"-Infinity"`. Zero is `0`, negative zero `-0`.
- **Enums** are their integer value (the tables name the enum type). **Booleans** are `true`/`false`.
  **Strings** use `\uXXXX` for anything outside printable ASCII.
- **Structs and objects** are objects with their fields (keys as above). Delegates, `SyncTrack` and the note list are
  never dumped.
- **Lists and arrays** are JSON arrays. **Dictionaries** are arrays of `[key, value]` pairs sorted by key.
- Notes are dumped by reference (above) inside engine state and events; the chart's and `final.notes` objects are the
  full note objects.
- **Times** are seconds (double). Ticks are integers. A song's time zero is its first tick.

## 7. Events

All engine callbacks of the Core are recorded. `args` per event name:

| name | args |
|---|---|
| `OnNoteHit` | `[engineIndex, noteRef]` (the index passed by the engine, then the note) |
| `OnNoteMissed` | `[engineIndex, noteRef]` |
| `OnStarPowerPhraseHit` | `[noteRef]` |
| `OnStarPowerPhraseMissed` | `[noteRef]` |
| `OnSustainStart` | `[noteRef]` |
| `OnSustainEnd` | `[noteRef, timeEnded, finished]` |
| `OnCountdownChange` | `[countdownLength, endTime]` |
| `OnStarPowerStatus` | `[active]` |
| `OnStarPowerReady` | `[]` |
| `OnSoloStart` / `OnSoloEnd` | `[SoloSection]` (object, section 10) |
| `OnCodaStart` / `OnCodaEnd` | `[CodaSection]` (object, section 10) |
| `OnLaneHit` | `[codaIndex, lane]` (coda lane hits) |
| `OnComboReset` | `[]` |
| `OnComboIncrement` | `[combo]` |
| `OnUnisonBonusAwarded`, `OnPlayerRevived` | `[]` |
| `OnOverstrum` (guitar) | `[]` |
| `OnOverhit` (drums) | `[]` |
| `OnPadHit` (drums) | `[action, noteWasHit, wereBonusPointsAwarded, wasOverhitInLane, noteType, velocity]` (`action` and `noteType` as integers: `DrumsAction`, `DrumNoteType`) |

## 8. Chart-only output

`--charts` loads each song (YARG's scanner + `LoadChart()`, the same call as play mode) and dumps the chart for every
requested instrument and difficulty. Inputs: a list file (one song folder per line, `#` comments allowed), song
folders, or a corpus root (scanned recursively). `--limit N` takes the first N folders in path order.

Per song one `<sha1(songDir)[0..16]>.json` plus one `index.json` in the output folder.

```json
{ "format": 1, "songDir": "...", "ok": true, "settings": { }, "syncTrack": { },
  "tracks": { "FiveFretGuitar": { "Expert": { "instrument": "...", "difficulty": "...", "notes": [ ], "phrases": [ ],
                                               "textEvents": [ ], "rangeShiftEvents": [ ] } } } }
```

- Tracks and difficulties that do not exist are left out; instruments default to the four above and difficulties to
  all five; a track that throws while loading is `{ "error": "Type: message" }`.
- Notes are the loaded chart as in play mode **before** the game-layer step of section 3.4: drum activator flags are
  not set. Note references use the difficulty's own note list.
- `--vocals` adds `song`: `{sections, globalEvents, lyrics, vocals, harmony}`. `lyrics` is the chart's lyrics line
  (`LyricsTrack.Phrases`); `vocals` and `harmony` list each part as `{isHarmony, phrases}`, a phrase being
  `{tick, tickLength, time, timeLength, note, lyrics}` with `note` its phrase note (the sung notes are its
  `childNotes`, dumped as notes are).
- `--no-notes` replaces each difficulty by `{noteCount, phraseCount}` (about 8 times faster and 15 times smaller).
- A song that fails (not scannable, parse error) gets `{format, songDir, ok: false, error}` and an entry with
  `ok: false` in `index.json`; the run continues. `index.json`: `{format, songCount, errorCount, scanMs, wallMs,
  badSongs (the scanner's bad-songs report), songs: [{songDir, file, loadMs, ok, error, totalMs}]}`.
- Songs are processed in parallel (one thread per core); timings are per song.

## 9. Things to know

- **Guitar has no ExpertPlus.** `GetDifficulty(ExpertPlus)` on a five-fret track throws; the case reports the error
  (non-zero exit). Drums have it: ExpertPlus keeps the 2x kick notes (`N 32` in `.chart`) that Expert drops, so a
  2x kick played on Expert is an overhit.
- **Drum fills do not activate Star Power by themselves**: the activator flag (section 3.4) does. The ordinary
  five-fret activation is the StarPower action (a = 9) with at least half a bar.
- **Bare engine band multiplier.** `bandMultiplier` is 0 unless `emulateEngineManager` is on, so base scores differ.
- **Inputs keep their own time.** A late-arriving input is queued with its original `t`, but the engine has already
  updated past it; one that arrives later than the hit window finds its note already missed (see the `*-late-arrival` cases).
- **The Core is not modified**; everything reaching private state (the settings the entry loads with, `Codas`) uses
  reflection.
- **Scanner requirements.** A song needs `notes.chart`/`notes.mid`, a `song.ini` with `song_length`, and an audio
  file named like a stem (`song.ogg`; the fixtures use empty files, nothing decodes them).
- Fixtures contain only original synthetic charts. No real songs are used.

## 10. Reference tables

Generated by `runCs.cjs --describe` from the Core types (reflection), so they follow the Core checkout. "JS key" is
what appears in the JSON, "C# member" the field it comes from.

#### Guitar engine state (YargFiveFretGuitarEngine)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_scheduledUpdates` | `_scheduledUpdates` | BaseEngine | `List<EngineFrameUpdate>` |
| `activeSustains` | `ActiveSustains` | BaseEngine | `SustainList<GuitarNote>` |
| `baseNoteScore` | `<BaseNoteScore>k__BackingField` | BaseEngine | `Int32` |
| `baseScore` | `<BaseScore>k__BackingField` | BaseEngine | `Int32` |
| `baseTimeInStarPower` | `<BaseTimeInStarPower>k__BackingField` | BaseEngine | `Double` |
| `codaHasStarted` | `<CodaHasStarted>k__BackingField` | BaseEngine | `Boolean` |
| `codas` | `Codas` | BaseEngine | `List<CodaSection>` |
| `currentCodaIndex` | `<CurrentCodaIndex>k__BackingField` | BaseEngine | `Int32` |
| `currentLaneIndex` | `CurrentLaneIndex` | BaseEngine | `UInt32` |
| `currentSoloIndex` | `<CurrentSoloIndex>k__BackingField` | BaseEngine | `Int32` |
| `currentStarIndex` | `<CurrentStarIndex>k__BackingField` | BaseEngine | `Int32` |
| `currentTick` | `<CurrentTick>k__BackingField` | BaseEngine | `UInt32` |
| `currentTime` | `<CurrentTime>k__BackingField` | BaseEngine | `Double` |
| `currentWaitCountdownIndex` | `<CurrentWaitCountdownIndex>k__BackingField` | BaseEngine | `Int32` |
| `effectiveButtonMask` | `<EffectiveButtonMask>k__BackingField` | GuitarEngine | `Byte` |
| `firstWhammyTick` | `<FirstWhammyTick>k__BackingField` | BaseEngine | `UInt32` |
| `frontEndExpireTime` | `FrontEndExpireTime` | GuitarEngine | `Double` |
| `hasFretted` | `HasFretted` | GuitarEngine | `Boolean` |
| `hasStrummed` | `HasStrummed` | GuitarEngine | `Boolean` |
| `hasTapped` | `HasTapped` | GuitarEngine | `Boolean` |
| `hasWhammied` | `HasWhammied` | GuitarEngine | `Boolean` |
| `hopoLeniencyTimer` | `HopoLeniencyTimer` | GuitarEngine | `EngineTimer` |
| `inhibitCoda` | `InhibitCoda` | BaseEngine | `Boolean` |
| `inputButtonMask` | `<InputButtonMask>k__BackingField` | GuitarEngine | `UInt16` |
| `inputQueue` | `InputQueue` | BaseEngine | `Queue<GameInput>` |
| `isBot` | `IsBot` | BaseEngine | `Boolean` |
| `isCodaActive` | `<IsCodaActive>k__BackingField` | BaseEngine | `Boolean` |
| `isFretPress` | `IsFretPress` | GuitarEngine | `Boolean` |
| `isSoloActive` | `<IsSoloActive>k__BackingField` | BaseEngine | `Boolean` |
| `isStarPowerInputActive` | `<IsStarPowerInputActive>k__BackingField` | BaseEngine | `Boolean` |
| `isWaitCountdownActive` | `<IsWaitCountdownActive>k__BackingField` | BaseEngine | `Boolean` |
| `laneAutohitExpireTime` | `LaneAutohitExpireTime` | BaseEngine | `Double` |
| `lastButtonMask` | `<LastButtonMask>k__BackingField` | GuitarEngine | `Byte` |
| `lastQueuedInputTime` | `<LastQueuedInputTime>k__BackingField` | BaseEngine | `Double` |
| `lastTick` | `<LastTick>k__BackingField` | BaseEngine | `UInt32` |
| `lastUpdateTime` | `<LastUpdateTime>k__BackingField` | BaseEngine | `Double` |
| `nextTrillNote` | `NextTrillNote` | BaseEngine | `Int32` |
| `noteIndex` | `<NoteIndex>k__BackingField` | BaseEngine | `Int32` |
| `playerNeedsRevive` | `PlayerNeedsRevive` | BaseEngine | `Boolean` |
| `previousStarPowerTickPosition` | `<PreviousStarPowerTickPosition>k__BackingField` | BaseEngine | `UInt32` |
| `reRunHitLogic` | `ReRunHitLogic` | BaseEngine | `Boolean` |
| `requiredLaneNote` | `RequiredLaneNote` | BaseEngine | `Int32` |
| `solos` | `Solos` | BaseEngine | `List<SoloSection>` |
| `standardButtonHeld` | `<StandardButtonHeld>k__BackingField` | GuitarEngine | `Boolean` |
| `starPowerActivationTime` | `<StarPowerActivationTime>k__BackingField` | BaseEngine | `Double` |
| `starPowerEndTime` | `<StarPowerEndTime>k__BackingField` | BaseEngine | `Double` |
| `starPowerIsAllowed` | `StarPowerIsAllowed` | BaseEngine | `Boolean` |
| `starPowerTickActivationPosition` | `<StarPowerTickActivationPosition>k__BackingField` | BaseEngine | `UInt32` |
| `starPowerTickEndPosition` | `<StarPowerTickEndPosition>k__BackingField` | BaseEngine | `UInt32` |
| `starPowerTickPosition` | `<StarPowerTickPosition>k__BackingField` | BaseEngine | `UInt32` |
| `starPowerWhammyTimer` | `StarPowerWhammyTimer` | BaseEngine | `EngineTimer` |
| `starScoreThresholds` | `<StarScoreThresholds>k__BackingField` | BaseEngine | `Int32[]` |
| `strumLeniencyTimer` | `StrumLeniencyTimer` | GuitarEngine | `EngineTimer` |
| `sustainBurstThreshold` | `SustainBurstThreshold` | BaseEngine | `UInt32` |
| `ticksPerFullSpBar` | `TicksPerFullSpBar` | BaseEngine | `UInt32` |
| `ticksPerHalfSpBar` | `TicksPerHalfSpBar` | BaseEngine | `UInt32` |
| `ticksPerQuarterSpBar` | `TicksPerQuarterSpBar` | BaseEngine | `UInt32` |
| `ticksPerSustainPoint` | `TicksPerSustainPoint` | BaseEngine | `Double` |
| `totalLanes` | `TotalLanes` | BaseEngine | `UInt32` |
| `treatChordAsSeparate` | `TreatChordAsSeparate` | BaseEngine | `Boolean` |
| `waitCountdowns` | `WaitCountdowns` | BaseEngine | `List<WaitCountdown>` |
| `wasNoteGhosted` | `<WasNoteGhosted>k__BackingField` | GuitarEngine | `Boolean` |
| `wasSpSustainActive` | `WasSpSustainActive` | BaseEngine | `Boolean` |
| `whammyTicksRemainder` | `WhammyTicksRemainder` | BaseEngine | `Double` |

#### Drums engine state (YargDrumsEngine)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_scheduledUpdates` | `_scheduledUpdates` | BaseEngine | `List<EngineFrameUpdate>` |
| `_wildcardMask` | `_wildcardMask` | DrumsEngine | `Int32` |
| `action` | `Action` | DrumsEngine | `DrumsAction?` |
| `activeSustains` | `ActiveSustains` | BaseEngine | `SustainList<DrumNote>` |
| `baseNoteScore` | `<BaseNoteScore>k__BackingField` | BaseEngine | `Int32` |
| `baseScore` | `<BaseScore>k__BackingField` | BaseEngine | `Int32` |
| `baseTimeInStarPower` | `<BaseTimeInStarPower>k__BackingField` | BaseEngine | `Double` |
| `codaHasStarted` | `<CodaHasStarted>k__BackingField` | BaseEngine | `Boolean` |
| `codas` | `Codas` | BaseEngine | `List<CodaSection>` |
| `currentCodaIndex` | `<CurrentCodaIndex>k__BackingField` | BaseEngine | `Int32` |
| `currentLaneIndex` | `CurrentLaneIndex` | BaseEngine | `UInt32` |
| `currentSoloIndex` | `<CurrentSoloIndex>k__BackingField` | BaseEngine | `Int32` |
| `currentStarIndex` | `<CurrentStarIndex>k__BackingField` | BaseEngine | `Int32` |
| `currentTick` | `<CurrentTick>k__BackingField` | BaseEngine | `UInt32` |
| `currentTime` | `<CurrentTime>k__BackingField` | BaseEngine | `Double` |
| `currentWaitCountdownIndex` | `<CurrentWaitCountdownIndex>k__BackingField` | BaseEngine | `Int32` |
| `firstWhammyTick` | `<FirstWhammyTick>k__BackingField` | BaseEngine | `UInt32` |
| `hitVelocity` | `HitVelocity` | DrumsEngine | `Single?` |
| `inhibitCoda` | `InhibitCoda` | BaseEngine | `Boolean` |
| `inputQueue` | `InputQueue` | BaseEngine | `Queue<GameInput>` |
| `isBot` | `IsBot` | BaseEngine | `Boolean` |
| `isCodaActive` | `<IsCodaActive>k__BackingField` | BaseEngine | `Boolean` |
| `isKickLaneActive` | `IsKickLaneActive` | DrumsEngine | `Boolean` |
| `isMidiDrumsInput` | `IsMidiDrumsInput` | DrumsEngine | `Boolean` |
| `isSoloActive` | `<IsSoloActive>k__BackingField` | BaseEngine | `Boolean` |
| `isStarPowerInputActive` | `<IsStarPowerInputActive>k__BackingField` | BaseEngine | `Boolean` |
| `isWaitCountdownActive` | `<IsWaitCountdownActive>k__BackingField` | BaseEngine | `Boolean` |
| `kick` | `Kick` | DrumsEngine | `Int32` |
| `kickLaneAutohitExpireTime` | `KickLaneAutohitExpireTime` | DrumsEngine | `Double` |
| `laneAutohitExpireTime` | `LaneAutohitExpireTime` | BaseEngine | `Double` |
| `lastQueuedInputTime` | `<LastQueuedInputTime>k__BackingField` | BaseEngine | `Double` |
| `lastTick` | `<LastTick>k__BackingField` | BaseEngine | `UInt32` |
| `lastUpdateTime` | `<LastUpdateTime>k__BackingField` | BaseEngine | `Double` |
| `nextTrillNote` | `NextTrillNote` | BaseEngine | `Int32` |
| `noteIndex` | `<NoteIndex>k__BackingField` | BaseEngine | `Int32` |
| `padHit` | `PadHit` | DrumsEngine | `Int32?` |
| `playerNeedsRevive` | `PlayerNeedsRevive` | BaseEngine | `Boolean` |
| `previousStarPowerTickPosition` | `<PreviousStarPowerTickPosition>k__BackingField` | BaseEngine | `UInt32` |
| `reRunHitLogic` | `ReRunHitLogic` | BaseEngine | `Boolean` |
| `requiredLaneNote` | `RequiredLaneNote` | BaseEngine | `Int32` |
| `solos` | `Solos` | BaseEngine | `List<SoloSection>` |
| `starPowerActivationTime` | `<StarPowerActivationTime>k__BackingField` | BaseEngine | `Double` |
| `starPowerEndTime` | `<StarPowerEndTime>k__BackingField` | BaseEngine | `Double` |
| `starPowerIsAllowed` | `StarPowerIsAllowed` | BaseEngine | `Boolean` |
| `starPowerTickActivationPosition` | `<StarPowerTickActivationPosition>k__BackingField` | BaseEngine | `UInt32` |
| `starPowerTickEndPosition` | `<StarPowerTickEndPosition>k__BackingField` | BaseEngine | `UInt32` |
| `starPowerTickPosition` | `<StarPowerTickPosition>k__BackingField` | BaseEngine | `UInt32` |
| `starPowerWhammyTimer` | `StarPowerWhammyTimer` | BaseEngine | `EngineTimer` |
| `starScoreThresholds` | `<StarScoreThresholds>k__BackingField` | BaseEngine | `Int32[]` |
| `sustainBurstThreshold` | `SustainBurstThreshold` | BaseEngine | `UInt32` |
| `ticksPerFullSpBar` | `TicksPerFullSpBar` | BaseEngine | `UInt32` |
| `ticksPerHalfSpBar` | `TicksPerHalfSpBar` | BaseEngine | `UInt32` |
| `ticksPerQuarterSpBar` | `TicksPerQuarterSpBar` | BaseEngine | `UInt32` |
| `ticksPerSustainPoint` | `TicksPerSustainPoint` | BaseEngine | `Double` |
| `totalLanes` | `TotalLanes` | BaseEngine | `UInt32` |
| `treatChordAsSeparate` | `TreatChordAsSeparate` | BaseEngine | `Boolean` |
| `waitCountdowns` | `WaitCountdowns` | BaseEngine | `List<WaitCountdown>` |
| `wasSpSustainActive` | `WasSpSustainActive` | BaseEngine | `Boolean` |
| `whammyTicksRemainder` | `WhammyTicksRemainder` | BaseEngine | `Double` |

#### Guitar stats (GuitarStats)

| JS key | C# member | kind | C# type |
|---|---|---|---|
| `averageMultiplier` | `AverageMultiplier` | field | `Single` |
| `bandBonusMultiplier` | `BandBonusMultiplier` | property | `Int32` |
| `bandBonusScore` | `BandBonusScore` | field | `Int32` |
| `bandComboUnits` | `BandComboUnits` | property | `Int32` |
| `bandMultiplier` | `BandMultiplier` | field | `Int32` |
| `codaBonuses` | `CodaBonuses` | field | `Int32` |
| `combo` | `Combo` | field | `Int32` |
| `comboInBandUnits` | `ComboInBandUnits` | property | `Int32` |
| `committedScore` | `CommittedScore` | field | `Int32` |
| `ghostInputs` | `GhostInputs` | field | `Int32` |
| `hoposStrummed` | `HoposStrummed` | field | `Int32` |
| `isFullCombo` | `IsFullCombo` | property | `Boolean` |
| `isStarPowerActive` | `IsStarPowerActive` | field | `Boolean` |
| `lanedNotesHit` | `LanedNotesHit` | field | `Int32` |
| `maxCombo` | `MaxCombo` | field | `Int32` |
| `maxSoloBonusPoints` | `MaxSoloBonusPoints` | field | `Int32` |
| `multiplierScore` | `MultiplierScore` | field | `Int32` |
| `noteScore` | `NoteScore` | field | `Int32` |
| `notesHit` | `NotesHit` | field | `Int32` |
| `notesMissed` | `NotesMissed` | property | `Int32` |
| `overstrums` | `Overstrums` | field | `Int32` |
| `pendingScore` | `PendingScore` | field | `Int32` |
| `percent` | `Percent` | property | `Single` |
| `scoreMultiplier` | `ScoreMultiplier` | field | `Int32` |
| `soloBonuses` | `SoloBonuses` | field | `Int32` |
| `starPowerActivationCount` | `StarPowerActivationCount` | field | `Int32` |
| `starPowerPhrasesHit` | `StarPowerPhrasesHit` | field | `Int32` |
| `starPowerPhrasesMissed` | `StarPowerPhrasesMissed` | property | `Int32` |
| `starPowerRevives` | `StarPowerRevives` | field | `Int32` |
| `starPowerScore` | `StarPowerScore` | field | `Int32` |
| `starPowerTickAmount` | `StarPowerTickAmount` | field | `UInt32` |
| `starPowerWhammyTicks` | `StarPowerWhammyTicks` | field | `UInt32` |
| `stars` | `Stars` | field | `Single` |
| `sustainScore` | `SustainScore` | field | `Int32` |
| `timeInStarPower` | `TimeInStarPower` | field | `Double` |
| `totalChords` | `TotalChords` | field | `Int32` |
| `totalNotes` | `TotalNotes` | field | `Int32` |
| `totalScore` | `TotalScore` | property | `Int32` |
| `totalStarPowerBarsFilled` | `TotalStarPowerBarsFilled` | field | `Double` |
| `totalStarPowerPhrases` | `TotalStarPowerPhrases` | field | `Int32` |
| `totalStarPowerTicks` | `TotalStarPowerTicks` | field | `UInt32` |

#### Drums stats (DrumsStats)

| JS key | C# member | kind | C# type |
|---|---|---|---|
| `accentsHit` | `AccentsHit` | field | `Int32` |
| `averageMultiplier` | `AverageMultiplier` | field | `Single` |
| `bandBonusMultiplier` | `BandBonusMultiplier` | property | `Int32` |
| `bandBonusScore` | `BandBonusScore` | field | `Int32` |
| `bandComboUnits` | `BandComboUnits` | property | `Int32` |
| `bandMultiplier` | `BandMultiplier` | field | `Int32` |
| `codaBonuses` | `CodaBonuses` | field | `Int32` |
| `combo` | `Combo` | field | `Int32` |
| `comboInBandUnits` | `ComboInBandUnits` | property | `Int32` |
| `committedScore` | `CommittedScore` | field | `Int32` |
| `dynamicsBonus` | `DynamicsBonus` | field | `Int32` |
| `ghostsHit` | `GhostsHit` | field | `Int32` |
| `isFullCombo` | `IsFullCombo` | property | `Boolean` |
| `isStarPowerActive` | `IsStarPowerActive` | field | `Boolean` |
| `lanedNotesHit` | `LanedNotesHit` | field | `Int32` |
| `maxCombo` | `MaxCombo` | field | `Int32` |
| `maxSoloBonusPoints` | `MaxSoloBonusPoints` | field | `Int32` |
| `multiplierScore` | `MultiplierScore` | field | `Int32` |
| `noteScore` | `NoteScore` | field | `Int32` |
| `notesHit` | `NotesHit` | field | `Int32` |
| `notesMissed` | `NotesMissed` | property | `Int32` |
| `overhits` | `Overhits` | field | `Int32` |
| `overhitsByAction` | `OverhitsByAction` | field | `Dictionary<Int32,Int32>` |
| `pendingScore` | `PendingScore` | field | `Int32` |
| `percent` | `Percent` | property | `Single` |
| `scoreMultiplier` | `ScoreMultiplier` | field | `Int32` |
| `soloBonuses` | `SoloBonuses` | field | `Int32` |
| `starPowerActivationCount` | `StarPowerActivationCount` | field | `Int32` |
| `starPowerPhrasesHit` | `StarPowerPhrasesHit` | field | `Int32` |
| `starPowerPhrasesMissed` | `StarPowerPhrasesMissed` | property | `Int32` |
| `starPowerRevives` | `StarPowerRevives` | field | `Int32` |
| `starPowerScore` | `StarPowerScore` | field | `Int32` |
| `starPowerTickAmount` | `StarPowerTickAmount` | field | `UInt32` |
| `starPowerWhammyTicks` | `StarPowerWhammyTicks` | field | `UInt32` |
| `stars` | `Stars` | field | `Single` |
| `sustainScore` | `SustainScore` | field | `Int32` |
| `timeInStarPower` | `TimeInStarPower` | field | `Double` |
| `totalAccents` | `TotalAccents` | field | `Int32` |
| `totalChords` | `TotalChords` | field | `Int32` |
| `totalGhosts` | `TotalGhosts` | field | `Int32` |
| `totalNotes` | `TotalNotes` | field | `Int32` |
| `totalScore` | `TotalScore` | property | `Int32` |
| `totalStarPowerBarsFilled` | `TotalStarPowerBarsFilled` | field | `Double` |
| `totalStarPowerPhrases` | `TotalStarPowerPhrases` | field | `Int32` |
| `totalStarPowerTicks` | `TotalStarPowerTicks` | field | `UInt32` |

#### Guitar engine parameters (GuitarEngineParameters)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `antiGhosting` | `AntiGhosting` | GuitarEngineParameters | `Boolean` |
| `enableLanes` | `EnableLanes` | BaseEngineParameters | `Boolean` |
| `hitWindow` | `HitWindow` | BaseEngineParameters | `HitWindowSettings` |
| `hopoLeniency` | `HopoLeniency` | GuitarEngineParameters | `Double` |
| `infiniteFrontEnd` | `InfiniteFrontEnd` | GuitarEngineParameters | `Boolean` |
| `maxMultiplier` | `MaxMultiplier` | BaseEngineParameters | `Int32` |
| `noStarPowerOverlap` | `NoStarPowerOverlap` | GuitarEngineParameters | `Boolean` |
| `soloBonusStarMultiplierThresholds` | `SoloBonusStarMultiplierThresholds` | BaseEngineParameters | `Single[]` |
| `soloTaps` | `SoloTaps` | GuitarEngineParameters | `Boolean` |
| `songSpeed` | `SongSpeed` | BaseEngineParameters | `Double` |
| `starMultiplierThresholds` | `StarMultiplierThresholds` | BaseEngineParameters | `Single[]` |
| `starPowerWhammyBuffer` | `StarPowerWhammyBuffer` | BaseEngineParameters | `Double` |
| `strumLeniency` | `StrumLeniency` | GuitarEngineParameters | `Double` |
| `strumLeniencySmall` | `StrumLeniencySmall` | GuitarEngineParameters | `Double` |
| `sustainDropLeniency` | `SustainDropLeniency` | BaseEngineParameters | `Double` |

#### Drums engine parameters (DrumsEngineParameters)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `enableLanes` | `EnableLanes` | BaseEngineParameters | `Boolean` |
| `hitWindow` | `HitWindow` | BaseEngineParameters | `HitWindowSettings` |
| `maxMultiplier` | `MaxMultiplier` | BaseEngineParameters | `Int32` |
| `mode` | `Mode` | DrumsEngineParameters | `DrumMode` |
| `noStarPowerOverlap` | `NoStarPowerOverlap` | DrumsEngineParameters | `Boolean` |
| `situationalVelocityWindow` | `SituationalVelocityWindow` | DrumsEngineParameters | `Single` |
| `soloBonusStarMultiplierThresholds` | `SoloBonusStarMultiplierThresholds` | BaseEngineParameters | `Single[]` |
| `songSpeed` | `SongSpeed` | BaseEngineParameters | `Double` |
| `starMultiplierThresholds` | `StarMultiplierThresholds` | BaseEngineParameters | `Single[]` |
| `starPowerWhammyBuffer` | `StarPowerWhammyBuffer` | BaseEngineParameters | `Double` |
| `sustainDropLeniency` | `SustainDropLeniency` | BaseEngineParameters | `Double` |
| `velocityThreshold` | `VelocityThreshold` | DrumsEngineParameters | `Single` |

#### Guitar note (GuitarNote)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_flags` | `_flags` | Note | `NoteFlags` |
| `_guitarFlags` | `_guitarFlags` | GuitarNote | `GuitarNoteFlags` |
| `_originalNextNote` | `_originalNextNote` | Note | `GuitarNote` |
| `_originalPreviousNote` | `_originalPreviousNote` | Note | `GuitarNote` |
| `disjointMask` | `<DisjointMask>k__BackingField` | GuitarNote | `Int32` |
| `flags` | `Flags` | Note | `NoteFlags` |
| `fret` | `<Fret>k__BackingField` | GuitarNote | `Int32` |
| `guitarFlags` | `GuitarFlags` | GuitarNote | `GuitarNoteFlags` |
| `nextNote` | `NextNote` | Note | `GuitarNote` |
| `noteMask` | `<NoteMask>k__BackingField` | GuitarNote | `Int32` |
| `parent` | `<Parent>k__BackingField` | Note | `GuitarNote` |
| `previousNote` | `PreviousNote` | Note | `GuitarNote` |
| `sustainTicksHeld` | `SustainTicksHeld` | Note | `UInt32` |
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |
| `type` | `<Type>k__BackingField` | GuitarNote | `GuitarNoteType` |
| `wasHit` | `WasHit` | Note | `Boolean` |
| `wasMissed` | `WasMissed` | Note | `Boolean` |

#### Drum note (DrumNote)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_drumFlags` | `_drumFlags` | DrumNote | `DrumNoteFlags` |
| `_flags` | `_flags` | Note | `NoteFlags` |
| `_originalNextNote` | `_originalNextNote` | Note | `DrumNote` |
| `_originalPreviousNote` | `_originalPreviousNote` | Note | `DrumNote` |
| `_padMask` | `_padMask` | DrumNote | `Int32` |
| `drumFlags` | `DrumFlags` | DrumNote | `DrumNoteFlags` |
| `flags` | `Flags` | Note | `NoteFlags` |
| `hitVelocity` | `HitVelocity` | DrumNote | `Single?` |
| `isDoubleKick` | `<IsDoubleKick>k__BackingField` | DrumNote | `Boolean` |
| `nextNote` | `NextNote` | Note | `DrumNote` |
| `pad` | `<Pad>k__BackingField` | DrumNote | `Int32` |
| `parent` | `<Parent>k__BackingField` | Note | `DrumNote` |
| `previousNote` | `PreviousNote` | Note | `DrumNote` |
| `stem` | `<Stem>k__BackingField` | DrumNote | `DrumStem` |
| `sustainTicksHeld` | `SustainTicksHeld` | Note | `UInt32` |
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |
| `type` | `<Type>k__BackingField` | DrumNote | `DrumNoteType` |
| `wasHit` | `WasHit` | Note | `Boolean` |
| `wasMissed` | `WasMissed` | Note | `Boolean` |

#### Tempo (TempoChange)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `beatsPerMinute` | `<BeatsPerMinute>k__BackingField` | TempoChange | `Double` |
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |

#### Time signature (TimeSignatureChange)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `denominator` | `<Denominator>k__BackingField` | TimeSignatureChange | `UInt32` |
| `denominatorBeatCount` | `<DenominatorBeatCount>k__BackingField` | TimeSignatureChange | `UInt32` |
| `isInterrupted` | `<IsInterrupted>k__BackingField` | TimeSignatureChange | `Boolean` |
| `measureCount` | `<MeasureCount>k__BackingField` | TimeSignatureChange | `UInt32` |
| `measureTick` | `<MeasureTick>k__BackingField` | TimeSignatureChange | `UInt32` |
| `numerator` | `<Numerator>k__BackingField` | TimeSignatureChange | `UInt32` |
| `quarterNoteCount` | `<QuarterNoteCount>k__BackingField` | TimeSignatureChange | `Double` |
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |

#### Beatline

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |
| `type` | `<Type>k__BackingField` | Beatline | `BeatlineType` |

#### Phrase

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |
| `type` | `<Type>k__BackingField` | Phrase | `PhraseType` |

#### Text event (TextEvent)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `text` | `<Text>k__BackingField` | TextEvent | `String` |
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |

#### Range shift (RangeShift)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `range` | `Range` | RangeShift | `Int32` |
| `size` | `Size` | RangeShift | `Int32` |
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |

#### SoloSection (event argument)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `endTick` | `<EndTick>k__BackingField` | SoloSection | `UInt32` |
| `noteCount` | `<NoteCount>k__BackingField` | SoloSection | `Int32` |
| `notesHit` | `<NotesHit>k__BackingField` | SoloSection | `Int32` |
| `soloBonus` | `<SoloBonus>k__BackingField` | SoloSection | `Int32` |
| `startTick` | `<StartTick>k__BackingField` | SoloSection | `UInt32` |

#### CodaSection (event argument)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_actionToScoringZone` | `_actionToScoringZone` | CodaSection | `Dictionary<Int32,Int32>` |
| `_fretMode` | `_fretMode` | CodaSection | `Boolean` |
| `endTime` | `<EndTime>k__BackingField` | CodaSection | `Double` |
| `lastCollectedTime` | `<LastCollectedTime>k__BackingField` | CodaSection | `Double[]` |
| `maxLaneScore` | `<MaxLaneScore>k__BackingField` | CodaSection | `Int32` |
| `scoringZones` | `<ScoringZones>k__BackingField` | CodaSection | `Int32` |
| `startTime` | `<StartTime>k__BackingField` | CodaSection | `Double` |
| `success` | `<Success>k__BackingField` | CodaSection | `Boolean` |
| `totalCodaBonus` | `<TotalCodaBonus>k__BackingField` | CodaSection | `Int32` |

#### WaitCountdown (element of waitCountdowns)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `tick` | `<Tick>k__BackingField` | ChartEvent | `UInt32` |
| `tickLength` | `<TickLength>k__BackingField` | ChartEvent | `UInt32` |
| `time` | `<Time>k__BackingField` | ChartEvent | `Double` |
| `timeLength` | `<TimeLength>k__BackingField` | ChartEvent | `Double` |

#### ActiveSustain<GuitarNote> (element of activeSustains)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `baseScore` | `BaseScore` | ActiveSustain | `Double` |
| `baseTick` | `BaseTick` | ActiveSustain | `UInt32` |
| `hasFinishedScoring` | `HasFinishedScoring` | ActiveSustain | `Boolean` |
| `isLeniencyHeld` | `IsLeniencyHeld` | ActiveSustain | `Boolean` |
| `leniencyDropTime` | `LeniencyDropTime` | ActiveSustain | `Double` |
| `note` | `Note` | ActiveSustain | `GuitarNote` |

#### ActiveSustain<DrumNote> (element of activeSustains)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `baseScore` | `BaseScore` | ActiveSustain | `Double` |
| `baseTick` | `BaseTick` | ActiveSustain | `UInt32` |
| `hasFinishedScoring` | `HasFinishedScoring` | ActiveSustain | `Boolean` |
| `isLeniencyHeld` | `IsLeniencyHeld` | ActiveSustain | `Boolean` |
| `leniencyDropTime` | `LeniencyDropTime` | ActiveSustain | `Double` |
| `note` | `Note` | ActiveSustain | `DrumNote` |

#### EngineTimer (value of the timer fields)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_speed` | `_speed` | EngineTimer | `Double` |
| `_startTime` | `_startTime` | EngineTimer | `Double` |
| `isActive` | `<IsActive>k__BackingField` | EngineTimer | `Boolean` |
| `name` | `Name` | EngineTimer | `String` |
| `timeThreshold` | `TimeThreshold` | EngineTimer | `Double` |

#### GameInput (element of inputQueue)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `action` | `Action` | GameInput | `Int32` |
| `axis` | `Axis` | GameInput | `Single` |
| `button` | `Button` | GameInput | `Boolean` |
| `integer` | `Integer` | GameInput | `Int32` |
| `time` | `Time` | GameInput | `Double` |

#### EngineFrameUpdate (element of _scheduledUpdates)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `reason` | `Reason` | EngineFrameUpdate | `String` |
| `time` | `Time` | EngineFrameUpdate | `Double` |

#### HitWindowSettings (value of parameters.hitWindow)

| JS key | C# member | declared in | C# type |
|---|---|---|---|
| `_minMaxWindowRatio` | `_minMaxWindowRatio` | HitWindowSettings | `Double` |
| `dynamicWindowGamma` | `DynamicWindowGamma` | HitWindowSettings | `Double` |
| `dynamicWindowScale` | `DynamicWindowScale` | HitWindowSettings | `Double` |
| `dynamicWindowSlope` | `DynamicWindowSlope` | HitWindowSettings | `Double` |
| `frontToBackRatio` | `FrontToBackRatio` | HitWindowSettings | `Double` |
| `isDynamic` | `IsDynamic` | HitWindowSettings | `Boolean` |
| `laneAutohitWindow` | `LaneAutohitWindow` | HitWindowSettings | `Double` |
| `laneProximityProtectionWindow` | `LaneProximityProtectionWindow` | HitWindowSettings | `Double` |
| `maxWindow` | `MaxWindow` | HitWindowSettings | `Double` |
| `minWindow` | `MinWindow` | HitWindowSettings | `Double` |
| `scale` | `Scale` | HitWindowSettings | `Double` |

