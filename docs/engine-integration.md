# Autochart Engine Integration

Autochart runs chart generation through a versioned engine pack. The renderer
never calls a model directly.

```text
Generate page → generation service → Electron IPC → engineManager
              → engine job JSON → ONNX engine → result.json + notes.chart
```

In the browser the same page talks to `engine/web/` instead: the engine runs
in a web worker over the same job/result shape (see "Browser engine" below).
One job at a time is a renderer guarantee (`src/services/generationQueue.js`
for the Library queue); the engine CLI owns one job per process.

## Generators

`engine/manifest.json` advertises nine generators. All run locally on
`onnxruntime-node`; there is no Python runtime.

| Generator id | Label | Part | Inpaint |
| --- | --- | --- | --- |
| `autochart.fretformer.v1-onnx` | Fretformer 1 | guitar | — |
| `autochart.fretformer.v2-onnx` | Fretformer 2 | guitar | — |
| `autochart.fretformer.v2-inpaint-onnx` | Fretformer 2 Inpaint | guitar | yes |
| `autochart.fretformer.v2-lite-onnx` | Fretformer 2 Lite | guitar | yes (its own) |
| `autochart.fretformer.v3-guitar-onnx` | Fretformer 3 | guitar | yes |
| `autochart.fretformer.v3-drums-onnx` | Fretformer 3 Drums | drums | yes |
| `autochart.fretformer.v3-bass-onnx` | Fretformer 3 Bass | bass | yes |
| `autochart.fretformer.v3-vocals-small-onnx` | Vocals Small | vocals | — |
| `autochart.fretformer.v3-vocals-large-onnx` | Vocals Large | vocals | — |

Generators are downloaded models, not bundled. The catalog default pack is
`fretformer-3-guitar` (`engine/catalog.json` `defaults`); new projects start
on the user's pick, else that default even before it is downloaded (Generate
offers the download in place), else any downloaded generator.

Two pipelines sit behind the nine ids:

- **Fretformer 3 and Vocals** (`v3-*`): mel-stem separation → beat finder →
  beat-diffusion drafting (guitar, bass, drums) or the vocals language model.
- **Fretformer 1 and 2** (`v1`, `v2`, `v2-inpaint`, `v2-lite`): Demucs
  separation → Beat This detection → autoregressive transcriber → `.chart`.
  Fretformer 2 Lite reads only the full mix and skips separation.

The stage modules (`engine/lib/onnx/*.mjs`) are ES modules shared by the
desktop and browser engines. They reach ONNX Runtime, graph files and tables
only through the host seam in `runtime.mjs`: `sessionLoader.cjs` installs an
`onnxruntime-node` host on the desktop, `engine/web/host.mjs` installs an
`onnxruntime-web` host (WebGPU, with the wasm backend as CPU). `pipeline.mjs`
holds the stage orchestration both hosts run.

## Fretformer 3 pipeline

```text
audio → mel-stem separation → beat finder → beat diffusion → .chart
                                   ↘ section model (structure lane)
```

### Separation: mel stems

Fretformer 3 and Vocals separate with a mel stem model (`melStems.mjs`;
`separation.model: "mel-stems"`, stem set `mel_stems`, stems drums, bass,
vocals, guitar, other and piano). The model hears the mix and writes each
stem's mel spectrogram as a mask on the mix's own mel. It makes no stem
audio: its mels are the stem mel tables the note model reads (see
"Separations are kept as mel tables"). A stem to listen to (`keepStems`, or
`needStems` for the Separation cards) is rendered from those tables as a mask
on the mix (`stemRender.mjs`), never by separating again.

### Beat finders

Three timing detectors exist (see "Timing detectors" for the job fields):

- **`beat_this_custom_timing`** — the fine-tuned Beat This graphs
  (`beatDetect.mjs`), optionally through the grid smoother. This is the
  optional `beat-this-ft4-1` component and the catalog's default detector.
- **`md_beat_this`** — the masked-diffusion beat finder (`mdBeat.mjs`; engine
  id `md_beat_this_v1_onnx`, component `md-beat-1`). Fretformer 3 and Vocals
  generators declare `capabilities.mdTiming`. The app synthesizes this
  detector option when a Diffusion model is installed
  (`src/data/generationSettings.js`); once one is installed, every model's
  runs can borrow it. `engine/catalog.json` `timingOptions` lists only the
  other two detectors.
- **`source_chart_sync`** — reuses an imported chart's tempo map; no beat
  model runs.

`beatDetectorFor` in `pipeline.mjs` picks the detector a model has: the one
asked for when the model folder has it, else the one it has.

### Beat-diffusion drafting and redraws

Guitar, bass and drums are written a beat at a time, not left to right
(`beatDiffusion.mjs`, model format `beat_diffusion_v1`):

- A causal structure writer lays down the structure lane first (sections,
  solos, star power), for models that have one. Drums has no structure lane:
  four graphs, notes lane only, and its fills are placed bar by bar first so
  they end on the downbeat with a crash (manifest description).
- Every beat's notes are drafted together by confidence-ordered unmasking.
- The weakest bars are re-masked and redrawn (`reviseRounds` and friends in
  the stage's sampler defaults), then the two lanes join into one chart
  event stream (`beatLanes.mjs`; drums: `drumTokens.mjs`).

Streaming `beat_diffusion` events carry every drafting step to the live
board. Greedy decoding (temperature 0) is the CPU parity bar;
`engine/test/beat-diffusion-parity.cjs` checks it token for token against
the reference decode loop.

### Section model

A beat-diffusion model whose folder has a section model writes the
structure itself (`sectionModel.mjs`): from the note model's audio encoder
output and per-beat form hints, several takes are sampled together and the
one the others agree with most is kept. It writes sections, solos and star
power in place of the note model's writer, and on long songs it runs
windowed (see "Long songs"). Parity:
`engine/test/section-model-parity.cjs`.

### Long songs: sliding windows

A model reads a limited number of beats (1280 by default). Songs longer
than the limit are charted a window at a time (`slidingWindow.mjs`): each
window is a self-contained stretch with its beats shifted to start at 0,
window offsets stay bar-aligned, and the overlap is committed context the
next window re-reads, so a seam is never cold. Lookahead is generated but
not committed; the next window re-charts it.

- Beat diffusion: `windowSize 1024, overlap 512, lookahead 0`.
- Section model and the autoregressive transcriber use their own
  overlap/lookahead (`windowParams` scales them to the model's cap).

Fretformer 1 is the exception: its decode samples while its prefix feeds, so
it cannot be continued across windows and keeps its model's own 1,280-beat
clamp (`pipeline.mjs`); Fretformer 2 and 3 chart longer songs in windows.

### Live song map

`songMap.mjs` turns a run into the levels behind the live scoreboard: mix
and stem loudness over time, plus the beats. The engine streams `song_map`
events (`kind: "mix"`, `"stems"`, then `"beats"` with `final: true`) as
separation and timing settle, and stores the map beside the separation
(`song_map.json`) so a cached run still shows it. `electron/engineManager.cjs`
forwards the events; `src/pages/generate/liveScore.js` holds the board's
state. The map drives the display only; nothing in it feeds the chart.

## Vocals generator

Vocals Small and Large (`v3-vocals-small-onnx`, `v3-vocals-large-onnx`) are a
speech-recognition language model taught to write a vocals chart
(`vocalLm.mjs`, format `vocal_lm_v1`): it hears the vocal stem, writes each
segment's lines, then its notes and syllables beat by beat under a grammar
mask, and a forced aligner re-places the syllables where they are sung.

- **Lyrics fields.** `generation.resolved.lyrics` (the pasted text, empty
  when the model writes the words from the singing) and
  `generation.resolved.lyricsLanguage` (`en`, `es`, `pt`, `ja`, or empty to
  let the model guess), normalized in `engine/lib/transcriberSettings.mjs`
  (20,000 characters at most). `payload.lyricsOrigin` (`pasted`, `lookup`,
  `lrc`) rides along as a count field only; the engine never reads it.
  Japanese lyrics are stored as themselves and as romaji, and the prompt
  calls that language Spanish: kana would come back unreadable to the
  aligner (`LM_PROMPT_LANGUAGE` in `vocalLm.mjs`).
- **Segments.** The song is cut into ~24 s segments (`vocalLmAudio.mjs`: the
  stem model's vocal mask, Whisper features). For each segment the model
  reads the pasted lyrics with the last two lines it wrote, then writes the
  lines sung in the segment and then the notes. Decoding is greedy, with
  temperature fallbacks when lines run on or a segment has no notes under
  its words. A segment whose notes stop short of its lines ends at the
  first unfinished word, and the next segment starts there.
- **Aligner.** `vocalAlign.mjs` re-places each segment's syllables at the
  times its lines are sung, using the installed aligner component
  (`vocal-aligner-1`). The take's words are saved with it (the report's
  `lyrics`; the pitched notes, which a `.chart` cannot hold, ride in the
  report's `vocals`).
- **`align-lyrics` command.** Word by word, for the Lyrics tab's timed-lyrics
  takes: Electron sends `job.alignLyrics: { lines: [{ start, end,
  syllables }] }` (seconds; `end` is `null` for an empty stamp) and the
  engine returns `result.alignLyrics.lines` with per-syllable `times`,
  matched by the same aligner (`lyricsAlign.mjs`). Nothing is saved by the
  command; the take is made from the matched times.

Exports: a song whose slotted vocals are sung exports a `notes.mid`
(`shared/vocalsExport.js` moves the take onto the chart's beat map,
`shared/chartMidi.js` writes the chart as MIDI with `PART VOCALS`);
otherwise its `notes.chart` gets the words as lyric events in phrases.
Import runs the other way: a folder with only a `notes.mid` is read as
`.chart` text by `src/lib/chart/midiChart.js`.

## Transcriber pipeline (Fretformer 1 and 2)

```text
audio → Demucs separation → Beat This + smoothing → transcriber → .chart
```

`pipeline.mjs` orchestrates the stages; `transcribe.mjs` is the
encoder/decoder. Per-model differences come from the model folder's
`manifest.json` (`manifest.mjs` reads it):

- **Separation.** Fretformer 1 uses its folder's Demucs graphs. Fretformer 2
  and its Inpaint model use `htdemucs_6s` (six sources, piano summed into
  other), cached in `<separation workspace>/stems_htdemucs_6s/` next to
  Fretformer 1's `stems/`. Results report every stem set under
  `sourceSeparation.stemSets`.
- **Features.** Fretformer 2 reads six mel channels (full, drums, bass,
  vocals, guitar, other) with a dB reference over those six. Lite reads only
  the full mix (`channelOrder: ["full"]`), so `needsStems(manifest)` is
  false: the `demucs` stage emits as `skipped` and the result leaves it out
  of `stages`. Lite lists the `htdemucs_6s` stem set anyway, so the
  separation cards use Fretformer 2's separation while Lite is selected.
- **Knobs and CFG.** Speed, chords, HOPOs, taps and movement
  (`capabilities.descriptorKnobs`). Fretformer 2 looks knob tokens up at
  `DESC_BASE + 8k` and samples only after the whole prefix
  (`decode.sampleOnlyAfterPrefix`, which is also what lets it chart long
  songs in windows); CFG runs only when a knob is set. Fretformer 1's
  manifest has neither, so it keeps its original lookup and sampling.
- **Markers.** Fretformer 2 and Lite write solo and section markers
  (`capabilities.structureMarkers`); "Force a solo" (`forceSolo.mjs`)
  re-charts from the likeliest solo start when none was sampled. Fretformer 1
  marks no solos.
- **Inpaint.** The transcriber models' Inpaint tab uses fill-in-the-middle
  (`inpaint.mjs` with Fretformer 2 Inpaint; Lite inpaints its own takes
  without stems, and Fretformer 2's Inpaint on a Lite take separates first).
  Fretformer 3 parts inpaint through the beat-diffusion path instead: the
  app sends the take's chart text and tick regions
  (`job.inpaint: { chartText, regions, … }`), and only the picked regions
  are rewritten. One known gap: when the inpaint model is not downloaded,
  the Inpaint tab says to download it in Settings, where Generate offers
  the download in place.

### Decoder graphs

The exported decoders copy the whole self-attention cache every token, so
decoding slowed as the chart grew. Both hosts rewrite the graphs as they
load; the model files stay as they are, and a graph the rewrite does not
recognize loads as is.

- **CPU** (`decoderInPlace.mjs`, through the `cpuGraph` session option):
  reads each layer's cache in place from a buffer with spare rows and
  returns only the new rows. `fusedAttention.mjs` folds the exported
  attention into one fused MultiHeadAttention for CPU sessions.
  `engine/test/decoder-inplace-parity.cjs` checks the rewrite.
- **Desktop WebGPU** (`decoderLayerKv.mjs`, through `gpuGraph`): each
  layer's cache is its own tensor with spare rows, the new row is written
  in place, and weight matmuls are split along their inner dimension. The
  cache stays on the device; `sliceCache` cuts it there for Force a solo.
  `engine/test/decoder-layerkv-parity.cjs` checks it. The browser host
  keeps the exported graphs.

Demucs STFTs run in JS (`stft.mjs`, FFT). While the core network runs, the
next chunks' analysis and the last chunks' inverse STFT run on worker
threads (`stftTasks.mjs`, started by the host: `stftWorker.cjs` on the
desktop, `engine/web/stftWorker.mjs` in the browser); chunks are still
overlap-added in order, so stems and progress events match one thread.
`engine/test/stft-workers-parity.cjs` checks both. Fretformer 1's folder
still lists two STFT basis graphs its published pack pins; the engine no
longer loads them and the browser does not download them.

## Separations are kept as mel tables

Stems feed the note models nothing but mel features (beats come from the
mix), so a separation is stored as those features (`melTables.mjs`,
`mel-tables.bin` in the stem folder, about 1.2 MB per minute of audio)
instead of its stems (about 100 MB per minute). This is the same store for
both separation kinds:

- **Demucs:** right after separation, the engine runs the mel graph on each
  stem channel on the CPU, clips 80 dB under the loudest stem, rounds to
  1/256 dB and stores the result delta-coded and gzipped.
- **Mel stems:** the separation model writes the stem mels directly
  (`separateWithMelStems` in `pipeline.mjs`), and the same rounding and
  storage apply.

Every generation and inpaint reads the rounded tables
(`buildBeatMel({ melTables })`), whether just made or stored, so a seed
gives the same chart on every later run. The mix's own mel channel is
computed from the song each run. Tables are tagged with the mel recipe and
the stored channels; a model that reads other ones separates again. Stems
stay when `settings.keepStems` is on or the job sets `needStems`. A stem
folder from before tables were kept gets its tables on first use, then
loses its stems. `separationStemSets` reports `stemSets[id].melTables` for
folders with tables and no stems, and the app treats those separations as
done.

## Beat maps

Beat maps belong to the analysis audio, not to a separation. Every generator
and separation of the same audio (same file, same lead-in) shares one map per
timing setting at
`<cache>/features/fretformer_timing_v1/<audio sha256>/<timing key>/beats.json`
(`job.timingWorkspace`), so takes from different models, or from a
regenerated separation, carry the same `[SyncTrack]` and can share a final
chart. Maps written by older versions under `<separation workspace>/timing/`
are adopted on first use: the active separation's first, then the default
separation's, then any other. Re-running the same detector on the same audio
and settings gives the same map; a different detector (Beat This vs
Diffusion) gives a different one. The levers that change a beat map are the
timing detector, smoothing, and lead-in silence (which changes the analysis
audio).

## Timing detectors

The timing stage produces the beat grid the note models are conditioned on
and the `[SyncTrack]` the chart ships with. `generation.resolved.timingDetector`
names the detector; `generation.resolved.detector` is its engine form.

| `timingDetector` | Runs | Notes |
| --- | --- | --- |
| `beat_this_custom_timing` | Beat This graph | Default for projects from bare audio. Optional grid smoother: spurious/missed-beat cleanup, folding short double-time bursts over 300 BPM back onto the surrounding tempo, short-glitch repair, edge-preserving local line fit. Tempo anchors rounded to `bpmRound` with error feedback; exact tempo written where rounding alone would move a beat over 5 ms. |
| `md_beat_this` | Diffusion beat finder | App-synthesized option when a Diffusion model is installed (see "Beat finders"); the catalog's `timingOptions` does not list it. |
| `source_chart_sync` | nothing | Reuses an imported chart's tempo map (below). |

`source_chart_sync`: Electron writes the picked version's chart to
`<jobDir>/source_chart/notes.chart` and passes `job.sourceChart` with its
SHA-256. The engine verifies that hash, takes one beat per quarter note from
the `[SyncTrack]`, places downbeats at measure starts, and emits the source
tempo and time-signature events verbatim, retaining the source resolution
and chart offset so imported and generated difficulties can combine. No beat
model runs, smoothing and lead-in silence are forced off, and the timing
cache key includes the source chart hash. A chart with no usable
`[SyncTrack]` fails the job rather than falling back to detection.
`engine/lib/chartTiming.mjs` holds the tempo-map math and
`npm run test:source-chart-timing` gates it.

A project that ships an imported `notes.chart` defaults to
`source_chart_sync`, so importing a song reuses its human sync track unless
the detector is changed; that choice is then remembered with the project's
saved generation settings.

## Song sections

Guitar takes keep their own sections, and the final chart ships the Expert
slot's take's (else the hardest filled slot's). Fretformer 3 guitar runs
write their sections, solos and star power themselves, through the section
model when the model folder has one (windowed on long songs). A song with no
guitar take in its final chart gets its sections from a drums, bass or
vocals run instead: when the song has none yet and no imported chart names
any, Electron sets `job.songSections: true` (`songSectionsWanted` in
`electron/generatedTake.cjs`) and the engine runs an installed guitar
model's section model alone (that model's mel features from the run's mel
tables and beats, its audio encoder, then the section model at Expert). The
result reports `songSections: { list: [{ timeSec, name }], from, timingKey }`,
times in seconds of the song's audio without the lead-in, and the app keeps
it as `record.sections`. The pass needs a guitar model with a section model
that reads the same mel tables; without one, or on any error, it is skipped
and the take still saves. Its sections are cached in `sections.json` beside
the beats, by section model. Guitar runs never read `record.sections`.

Models that write no structure tokens get star power from rules instead:
`shared/starPowerRules.js` places it for drums, bass, vocals and tokenless
guitar models (`npm run test:star-power-rules`).

## Job and result contract

Electron writes jobs under `<settings.cacheFolder>/jobs/<jobId>/job.json`.
The engine CLI takes one command per process:

```text
autochart-engine <generate|prepare-demucs|align-lyrics> --job <job.json>
```

`generate` is the chart job. `prepare-demucs` separates (or renders the
requested stems) without charting. `align-lyrics` matches timed lyrics to
the singing and writes no chart (see "Vocals generator").

Base job fields (`electron/engineManager.cjs`):

| Field | Meaning |
| --- | --- |
| `schemaVersion`, `jobId` | Always `1`; the job's id |
| `generatorId`, `generatorLabel`, `generator` | The picked generator and its full manifest entry |
| `engineVersion` | From `engine/manifest.json` |
| `audioPath`, `audioSha256`, `originalAudioSha256`, `audioIdentity`, `sourceTransform` | The cached analysis audio and its lead-in transform |
| `outputDir`, `cacheDir`, `title`, `metadata` | Where output goes; song title/metadata |
| `hardwareMode`, plus device overrides | `auto`, `webgpu`, `cuda` (Linux), or `cpu` |
| `keepStems` | Keep rendered stem WAVs, not only mel tables |
| `engine: { platform, runtime, modelsFolder, modelRoots }` | Host facts and model roots (`modelManager.rootCandidates`) |
| `createdAt` | Job creation time |

Conditional fields on a `generate` job: `difficulty` (default `expert`),
`generation` (the normalized controls and resolved settings the engine
reads: knobs, NPS, guidance, solos, lyrics), `demucsWorkspace`,
`timingWorkspace`, and, when set, `sourceChart`, `demucsSeparation`,
`inpaint`, `songSections: true`, and the vocals `lyricsOrigin` count field.
A `prepare-demucs` job adds `command` and `needStems`. An `align-lyrics`
job adds `alignLyrics` (see "Vocals generator").

`generation.resolved.swapCymbals` (drums) writes blue cymbals on green and
green ones on blue. Only the chart and the live events change; the model's
tokens stay in the usual layout. An `inpaint` request on a take made that way
sets `inpaint.swapCymbals`, so the engine swaps the chart back for the model
and swaps the new notes to match.

The engine writes `result.json`, `chart/notes.chart` and
`chart/full_song_report.json` to the output directory (an `align-lyrics`
result carries `alignLyrics.lines` instead of a chart). A completed
generate result carries:

| Field | Meaning |
| --- | --- |
| `status`, `jobId`, `generatorId`, `generatorLabel`, `engineVersion`, `outputDir` | Identity |
| `chartPath`, `reportPath`, `timingPath`, `logPath` | Output files |
| `generation` | The effective generation settings the run used |
| `provenance` | Kind, runtime devices (requested, resolved, per stage), stages, settings, `sourceSeparation`, `sourceChart` |
| `cache` | `cacheDir`, `workspace`, `timingMode` |
| `metrics` | Token stats, chart validation, decode issues, event and note counts, timing |
| `sourceSeparation`, `sourceTransform` | The separation the take was charted from |
| `songSections` | Present when the sections pass ran (see "Song sections") |

Electron completes the response with `chartText`, the parsed `report`, and
`sourceSeparation` extended with `cache`, any `stems`, and `stemSets` (each
reporting its `melTables` when it holds tables and no stems). It also
streams `stage`, `log`, `partial_chart`, `song_map`, `beat_diffusion` and
`align_progress` events as JSON lines. Keep this job/result shape and the
event stream stable when changing the engine.

For project-backed jobs, Electron commits the completed take to the project
before returning the generation response. This save is independent of the
renderer page and is deduplicated by job ID. Project writes are serialized;
metadata edits use partial updates so favoriting a project cannot replace a
newly saved take with an older version list. The `project_saved` event
refreshes the library and any idle workspace reopened after a renderer
reload. `npm run test:generation-navigation` exercises repeated Library
navigation, background completion, renderer reload during generation,
duplicate completion, and concurrent favorite updates against the real
Electron preload and library store with deterministic engine responses.

## Browser engine

`engine/web/` runs the same pipeline in a web worker: `audio.mjs` (decode +
resample), `host.mjs` (runtime host, device choice, model manifest over
HTTP), `generate.mjs` (`generateChart`), `jobs.mjs` and `engine.worker.mjs`.
The page must be cross-origin isolated (COOP `same-origin`, COEP
`require-corp`) so the wasm backend can use threads. On WebGPU, charts match
the desktop byte for byte. In `auto` mode the transcriber moves to CPU when
a GPU readback takes longer than 20 ms (`SLOW_READBACK_MS` in `host.mjs`);
Firefox polls GPU work about every 100 ms, which the readback pump brings
down, but per-token decoding still runs slower there than on CPU, so a
browser that needed the pump decodes on CPU. A run asking for `webgpu`
explicitly keeps it. The CPU backend's separation differs slightly from
native CPU, so CPU-only browser charts are valid but not identical to the
desktop's.

Development and testing go through the Vite web config, not a separate spike
harness:

```bash
npm run web:dev   # http://127.0.0.1:5174/web.html
```

`web:dev` serves installed models at `/models/` from `AUTOCHART_MODELS_DIR`
(default `~/.local/share/autochart/models`); the prebuilt web app loads
models from the same pinned repositories as the desktop app, or from
`VITE_AUTOCHART_MODELS_URL` when set. `npm run web:build` writes `dist-web/`
with the isolation headers in a generated `_headers` file for the static
host. Browser checks: `npm run test:web-model-store`,
`npm run test:web-model-download`, `npm run test:web-audio`.

Models live in Cache Storage (`modelStore.mjs`) and separations in the
origin private file system (`stemStore.mjs`), so phones can run short of
room. A catalog file is stored once by content, at
`/__autochart-blob/<sha256>`: the same bytes are kept once whichever model
folder or repository they came from (the stem model and the beat finder are
shared by every part), and removal keeps bytes another model still uses.
Each downloaded file is checked against its sha256 in `engine/catalog.json`;
a cached file whose hash is not the catalog's is dropped and downloaded
again. Before a model downloads, `navigator.storage.estimate()` must leave
room for it (plus 5%): the Generate console and Settings say so and hold the
download, and a job checks the whole model before separating. If a write
still fails for quota, the job stops with a `storage_full` error and that
model's other files are removed. After a run or download the page asks for
persistent storage, so the browser keeps the models when space runs low. A
separation is kept as its mel tables (see "Separations are kept as mel
tables"); stems (raw float32, hundreds of MB a song) are stored only when
asked for to play them, and only for songs with a job running: a job for one
song removes every other song's stems (`removeStemsExcept`), and opening the
page clears the stems and analysis audio a closed tab left
(`clearLeftovers`), unless another tab holds the `autochart-open-tab` lock.
Each run's analysis audio stays until then, since finished takes export
from it. Settings in the browser shows what is stored, and removes one
model's files or every model and stored separation (each run's analysis
audio stays: its takes play on it).

## Model catalog and installation

`engine/catalog.json` pins every model artifact and attribution/license file
by canonical path, byte size and SHA-256, grouped into versioned components.
A component is one folder of files in one repository; its `requires` are the
components it cannot run without (the stem model, the beat finder, the
vocals aligner), `optionalRequires` are used when present, and files may
name the devices they load on (a graph's CPU or WebGPU build). Packs group
the components a user downloads together. The default pack is
`fretformer-3-guitar`.

Four Hugging Face repositories are pinned in the catalog (`repos`): the
legacy `autochart-models` (Fretformer 1 and 2), `autochart-audio` (shared
audio components), `fretformer-3` (the F3 parts) and `autochart-vocals`
(Vocals Small and Large, the aligner). Each component resolves from its own
repo at its pinned revision (`shared/modelCatalog.js`); a repo with no
revision is not downloadable. `DEFAULT_ASSET_BASE_URL` in
`electron/assetInstaller.cjs` is only the legacy repo's fallback URL. The
catalog itself is never trusted from remote: only the `engine/catalog.json`
shipped with the app release decides what downloads.

Installed layout. Non-legacy components keep every downloaded file in a
folder named after the component (`<settings.modelsFolder>/f3-guitar-1/`,
`melsplit-1/`, …); the legacy components keep the folder their files name
(`fretformer-v1/`, `fretformer-v2/`, `fretformer-v2-inpaint/`,
`fretformer-v2-lite/`). `electron/modelManager.cjs` hashes the actually
installed bytes at those locations, and the engine receives the roots as
`job.engine.modelsFolder` and `job.engine.modelRoots`. In development,
`engine/models-onnx/<folder>/` is the fallback and may contain symlinks
(each generator names its folder in `generator.models.onnxFolder`).

Shared bytes. Components may share a path only with identical pins (the
license texts). The installer copies a file whose pinned bytes are already
installed at another catalog path instead of downloading it; the copy passes
the same size and SHA-256 checks, and a copy that fails them falls back to
the download. Sizes count distinct bytes (`uniqueBytes` in
`shared/modelCatalog.js`), so a pack that shares the stem model with an
installed part downloads only its own files.

Removal. Removing a pack takes its own components, then any shared
component in a folder of its own that no remaining model requires
(`componentsToRemove`). Bytes another kept component holds stay on disk,
and the freed size counts only the bytes the removed folders actually give
back. Deleting the model new projects start with moves the pick to another
downloaded model.

Files marked `source: "bundled-license"` (the eleven files in
`engine/licenses/`) are copied from the packaged app after the same pinned
checks, never requested from a host. Installer destinations are
strict children of the models root, downloads have bounded redirects,
timeouts and bytes, and archives are app-inspected before staged extraction
and promotion. Missing or corrupt models or license files block Generate and
direct the user back to Setup or Settings.

## Hardware modes

Hardware mode controls the ONNX execution provider: Automatic, WebGPU,
CUDA, or CPU.

- **WebGPU** is opportunistic and attempted only through a standalone Node
  runtime that can initialize Dawn (it cannot under
  `ELECTRON_RUN_AS_NODE`). Release builds download a checksummed,
  target-specific Node 24 runtime into `resources/node-runtime`;
  `engineManager.cjs` prefers `AUTOCHART_NODE_BIN`, then that bundled
  runtime, then a discovered system `node`. If ONNX Runtime cannot
  initialize a selected accelerated provider, the session loader latches the
  job to CPU and reports the fallback instead of failing generation.
  Automatic requests WebGPU and falls back the same way.
- **CUDA** is Linux only (`electron/runtimeSelection.cjs`,
  `src/data/hardwareModes.js`). Settings shows it only on Linux; a saved
  CUDA setting on Windows or macOS runs on WebGPU. It needs the user's own
  CUDA and cuDNN install, is not a release target, and only the Linux build
  carries ONNX Runtime's CUDA provider. There is no Core ML mode: on Apple
  Silicon it ran Demucs on CPU kernels, many times slower than WebGPU, and a
  saved Core ML setting becomes WebGPU.

On Windows, a bounded, cached display-adapter inventory identifies machines
reporting only Microsoft's software display adapters (such as Hyper-V
Video). These machines use CPU and emit a fallback event instead of running
WebGPU through software graphics. A timed-out, failed, empty, or malformed
inventory also selects CPU for that job and reports why: successful WebGPU
initialization alone does not prove a hardware adapter exists. Valid
hardware-only or mixed hardware/software inventories retain the normal
provider probe. Manual CPU mode avoids this query.

If an accelerated run fails with a hardware-related error, the generation page
offers **Retry using CPU**. It retains the failed run's song and generation
options, starts one new job, and overrides hardware only for that job. It
does not change the saved preference, retry unrelated errors, or offer
another CPU retry after automatic CPU fallback has already failed. The
navigation harness checks successful recovery and duplicate-click protection.

Each engine CLI process owns one job. After awaiting result persistence, it
drains stdout/stderr and exits with the job's status. This avoids a reproduced
ONNX Runtime 1.27.0 cleanup crash after a failed WebGPU adapter request on
Linux, including with the bundled Node 24 runtime. CPU fallback still
performs the full generation and writes a validated result; a failed job
exits nonzero. The workaround applies only to the disposable CLI process.
Related upstream cleanup failures are tracked in
[ONNX Runtime #29553](https://github.com/microsoft/onnxruntime/issues/29553).

## Cache and verification

Analysis cache is stored under the selected app-owned
`<cache parent>/Autochart Cache/engine` directory; it is generation input,
not disposable UI state. Preserve it or create a new generation variant when
changing timing or separation behavior. Older cache roots remain read-only
during migration and are never cleared as part of the owned cache directory.

For a clean end-to-end gate:

```bash
npm run build
npm run smoke:generate -- --wipe
```

The smoke script downloads the pack, exercises hardware fallback, requires
note-bearing `partial_chart` events, and verifies that the final chart has
notes. Stage logs include the requested and selected execution providers.
Generation is canceled after 15 minutes (asset installation is excluded); use
`--generation-timeout-seconds` for longer custom fixtures. This limit belongs
to the smoke harness and does not limit generation in the app. Its wipe mode
creates isolated, marked scratch directories and refuses to delete
pre-existing application or caller-owned paths.

The Fretformer 3 parity and regression scripts in `engine/test/` are manual
checks; their exact commands are listed in `docs/development.md`.
