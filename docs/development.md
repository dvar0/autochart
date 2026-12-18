# Developing Autochart

Autochart is a React 18 application hosted by Electron, with a local
Node/ONNX generation engine and a browser version that runs the same engine
in a web worker. Source files use JSX and plain CSS; Electron and engine
modules use CommonJS (`.cjs`). See [AGENTS.md](../AGENTS.md) for the
repository map and regression commands, and the
[engine integration guide](engine-integration.md) for the job/result
contract, model installation, GPU providers, timing, and cache behavior.
Read the engine guide before changing generation.

## Start the desktop app

Use Node 24.19.0 to match the release workflow and a compatible npm version.
Install the [native FFmpeg build prerequisites](ffmpeg-source-status.md) for
your OS, then run:

```bash
npm ci
npm run ffmpeg:prepare
npm run electron:dev
```

First-run setup offers Fretformer 3 Guitar by default and downloads the
pinned public model components it requires (shared components are fetched
once). No model checkout, Python runtime, account, or private download
server is required. Model files are excluded from the source repository. The
app locates installed models in the storage folder selected during setup.

Development launches can use your ordinary Autochart profile. To keep
testing separate, set `AUTOCHART_USER_DATA` to a dedicated test directory and
select separate project, model, and cache storage during setup. Do not point
cleanup or wipe commands at your real projects or game song library.

## Browser version

```bash
npm run web:dev
```

Open `http://127.0.0.1:5174/web.html`. This is the full browser app: the
engine runs in a web worker, folders import through a picker, and projects
persist in IndexedDB (settings in localStorage). The page must be
cross-origin isolated (COOP `same-origin`, COEP `require-corp`) so the wasm
backend can use threads; the dev server sends those headers.

Local models: the dev server serves installed models at `/models/` from
`AUTOCHART_MODELS_DIR` (default `~/.local/share/autochart/models`). Point it
at a desktop app's models folder to run against already-downloaded models:

```bash
AUTOCHART_MODELS_DIR=/path/to/models npm run web:dev
```

`npm run web:build` writes the production browser build to `dist-web/`,
loading models from the same pinned repositories as the desktop app (set
`VITE_AUTOCHART_MODELS_URL` for another host). Usage counts stay silent
unless the build bakes in a counts endpoint: `web:deploy` sets
`VITE_AUTOCHART_COUNTS_URL=/api/count`; a plain `web:build` sends nothing.

For UI-only work, `npm run dev` serves the desktop SPA preview on
`http://localhost:5173` (IndexedDB-backed, no generation). Fonts are bundled
through `@fontsource` in both. Dev builds also accept `?lang=xx` (a
pseudo-locale) to spot clipped or untranslated text.

## Model work

Anyone touching a component manifest regenerates the catalog entries from
the manifests under `engine/models-onnx/<component>/` and checks the result
in:

```bash
uv run scripts/prepare-huggingface.py --catalog
uv run scripts/prepare-huggingface.py --catalog --check
```

`--check` fails if `engine/catalog.json` would change. Publishing, pinning
new revisions, and upload examples are in
[huggingface-release.md](huggingface-release.md).

## Useful checks

```bash
npm run build
npm run test:v010:frontend
npm run test:v010:backend
npm run test:release-docs
npm run test:i18n
npm run artifact:check
```

There is no conventional test framework, linter, or formatter configured.
Custom harnesses live in `scripts/` and `engine/test/`. Run the checks
relevant to your change; [CONTRIBUTING.md](../CONTRIBUTING.md) gives
examples.

For an isolated model-install and generation smoke test:

```bash
npm run smoke:generate -- --wipe
```

The smoke uses the original procedural audio under `fixtures/demo/` and
requires note-bearing `partial_chart` events. It does not establish musical
quality.

## Fretformer 3 engine checks (manual)

These `engine/test/` scripts have no npm script and are not run by
`release:verify`. Run them by hand when you touch the Fretformer 3 stages;
each header documents its own usage. Fixtures, export folders and arguments
are the caller's:

```bash
# Beat-diffusion drafting and redraws, token for token against the reference
node engine/test/beat-diffusion-parity.cjs --model <model folder> --fixtures <dir> [--device webgpu]

# Diffusion beat finder against md_beat_this's own decode
node engine/test/md-beat-parity.cjs --model <export folder> [--device webgpu]

# Mel-stem separation against the training side's whole-song inference
node engine/test/mel-stems-parity.cjs --model <export folder> [--stage melsplit.json] [--device webgpu]

# Section model against the reference, on the export script's fixtures
node engine/test/section-model-parity.cjs --model <folder with the section graphs> --fixtures <dir>

# Long songs over a model's beat or token limit, end to end (unit part needs no models)
node engine/test/sliding-window-long-songs.cjs [--models <folder>] [--skip-onnx] [--baseline-dir <dir>] [--only unit|f3|bass|drums|ar|sections|inpaint|vocals]

# Beat-diffusion inpaint on guitar, bass and drums
node engine/test/beat-diffusion-inpaint.cjs --audio <path>
       [--generator autochart.fretformer.v3-guitar-onnx]
       [--part guitar|bass|drums]   (default: the generator's instrument)
       [--seed <int>] [--holes bar:40-44,bar:90-91 | beat:100-120,...]
       [--device cpu|webgpu] [--out <dir>] [--difficulty <hard>]

# Lyrics alignment unit checks (no models)
node engine/test/lyrics-align-unit.cjs

# Lyrics alignment on a real project folder (one with song.json)
node engine/test/lyrics-align-check.cjs <project-folder>

# Fretformer and Fretformer 2 on one song through the app's own job path
node engine/test/generator-switch-e2e.cjs --audio <song> --scratch <dir>
       [--models-folder <dir>] [--hardware cpu|auto] [--seed <int>]
       [--only v1|v2] [--app-root <checkout>] [--force-solo-audio <song>]
```

## Build a package

Build on the operating system you are targeting:

```bash
npm run dist:linux
# Or, on the matching native system:
npm run dist:win
npm run dist:mac
```

Packaging prepares the pinned FFmpeg build and standalone Node runtime.
`AUTOCHART_FFMPEG_PATH` overrides FFmpeg for development or diagnostics.
See [FFmpeg build instructions](ffmpeg-source-status.md).

`npm run release:verify -- --clean-install` runs the unified native release
gate using isolated scratch storage. It checks dependencies, security/path
boundaries, UI/media behavior, direct engine and WebGPU parity, packaged
generation, source integrity, and checksums. It can take substantial time
and rejects stale release output; preserve earlier artifacts before starting.

The YARG.Core gates need .NET 10 and a pinned YARG.Core checkout. On a
machine without them, `npm run release:verify -- --skip-yarg-core` is the
only opt-out: it skips the YARG.Core export, notes.mid, and engine parity
gates (CI on runners without .NET passes it). A public release cannot skip
them; run those gates on a machine that has them.

Public builds additionally require a clean commit tagged with the exact
package version and `--public-release`. Follow the
[release checklist](release-checklist.md) and
[publication instructions](github-release.md). The verifier builds artifacts;
it does not publish a GitHub Release.
