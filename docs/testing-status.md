# Beta testing status

Updated 2026-12-10. Autochart 0.3.0 was released on 2026-12-08 (tag
`v0.3.0`). This page records checks from the 0.3.0 preparation record
and maintainer playtesting. It does not claim runs that are not
recorded here.

## Current status

| Area | Recorded evidence | Limits |
| --- | --- | --- |
| YARG v0.15.0 loader | Nine guitar `.chart` export cases passed on Linux x64 against the release's actual scanner and chart loader: Easy/Medium/Hard/Expert, a combined final chart, 480-PPQ timing with a negative offset, padded audio with a delayed video, and the browser's and the desktop's `.sng` exports | Loader integration only. It does not exercise Unity gameplay or platform media decoders, and this harness covers guitar `.chart` cases |
| YARG on Linux | The maintainer reports repeated export and in-game playtesting over several months, with satisfactory playback and synchronization | Reported hands-on experience, not a versioned matrix of every difficulty, device and media combination |
| Clone Hero | Automated chart-format, audio and video conversion, and export checks passed in the recorded audit | No in-game Clone Hero playtest is recorded. YARG results are useful evidence, not a guarantee of identical behavior |

`npm run release:verify` runs the YARG.Core gates by default, including
the loader check above, the `notes.mid` export and import checks, and
the engine parity test. A local run without .NET or the pinned YARG.Core
checkouts warns and skips them. A public release run fails instead.
`--skip-yarg-core` skips them on purpose. This page does not record a
separate run date for those gates.

## Recorded 0.3.0 preparation checks

On 2026-12-06, before release, the following passed locally:
`test:i18n`, `test:package-allowlist`, `test:release-docs`,
`test:usage-counts`, `test:feedback-ask`, `test:web-model-store`,
`test:v010:frontend`, `test:v010:backend`, `test:installer`,
`test:library-recovery`, `test:imported-final-chart`,
`test:chart-interoperability`, `test:clone-hero-export`,
`test:export-stems-reopen`, `test:drum-edit`, `test:vocal-lyrics`,
`test:play-session`, the model-free part of
`engine/test/sliding-window-long-songs.cjs` (`--skip-onnx`), the Vite
desktop and web builds, and the application-security,
media-persistence and transactional-export scripts. The Hugging Face
catalog and privacy checks were also recorded as passing.

## Known generation limits

Timing and note quality vary. Fretformer 1 reads at most 1,280 beats
(about 10 minutes at 128 BPM), so a longer song can end without notes.
Fretformer 2, Fretformer 3 and Vocals chart a long song a stretch at a
time, up to 16,384 beats. See [generation tips](generation-tips.md).

See the [YARG](yarg-compatibility.md) and
[Clone Hero](clone-hero-compatibility.md) audits, and the
[release checklist](release-checklist.md) for the full automated gates
and manual checks.
