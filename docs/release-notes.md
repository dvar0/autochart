# Release notes

## 0.3.1

- **Multitrack imports:** Import a Clone Hero or YARG folder with `notes.mid`,
  `notes.midi` or `notes.chart` and Autochart mixes up to 16 standard audio
  tracks into one song for playback and chart generation. This works with or
  without `song.ogg` and includes split drums and vocals. Preview clips and
  crowd audio stay out of the mix. If you only heard one instrument in a
  previous import, **import the original folder again**.
- **Lead-in silence:** Preview and Edit now use the selected take's lead-in
  for vocals, bass, drums and guitar. Compare keeps takes aligned even when
  they start with different amounts of silence.
- **Compare:** Scroll over any lane to pause playback and move all takes
  together by one beat. Scroll up to go forward or down to go back.
- **Windows saves:** Fixed a file lock that could prevent saving a project
  or moving it to the trash while audio or video was paused.
- **Windows generation:** The installer and portable ZIP now include the
  Microsoft Visual C++ runtime files needed by the chart engine. This fixes
  a startup error on PCs with missing or outdated runtime files.

## 0.3.0

Autochart 0.3.0 expands from guitar-only charting to full-band chart generation,
adds a playable highway and redesigned editors across every instrument, and moves
desktop defaults to **Fretformer 3**.

### Highlights

- **Fretformer 3 (Guitar, Bass, Pro Drums) and Vocals (Beta):** Masked-diffusion
  models draft the entire song at once and refine weaker bars on Melsplit (`melsplit-1`), a faster mel
  stem model, and the Diffusion beat finder (`md-beat-1`), with
  sections, solos, star power, a live drafting board, and **Inpaint**
  (regenerating picked bars) across guitar, bass, and Pro Drums. Guitar has a
  **Notes per second** setting under **More settings**. Pro Drums writes 4-lane drums plus cymbals, 2x kick, ghost notes,
  accents, fills, and roll lanes. Vocals (Large on desktop, Small on desktop and
  web) hears singing, optionally reads pasted lyrics, writes notes and syllables,
  and aligns syllables where they are sung; a **Lyrics** tab also builds timed
  worded takes without a model.
- **Playable highway and stage audio tools:** Play through charts right on the
  stage with keyboard or controller input, slow playback from 100% down to 25%
  pitch-preserved speed (WSOLA), and solo or mute individual stems. Compare mode
  now shares one WebGL canvas across lanes and drops to half rate automatically
  when frames slip.
- **Redesigned editors and workflow:** Separate editors for guitar, bass, drums,
  and pitched vocals add **Copy**, **Paste** (interactive ghost placement),
  **Duplicate**, loop markers, song sections across every editor, and
  highway click-to-place editing, with a scrollable `?` shortcuts/help popover
  anchored cleanly in the editor header. Closing the app flushes pending edits,
  and interrupted project saves recover automatically from backup.
- **Full-band queue & inline part downloads:** Queue any mix of guitar, bass,
  drums, and vocals across songs in the Library (with Shift-click range
  selection), queue remaining parts directly from a song page while another run
  is active, and download missing part packs straight from Generate or Settings.
- **`.mid` import and sung-vocals `notes.mid` export:** Songs with `notes.mid`
  import into editable projects keeping every instrument and difficulty, and
  songs with sung vocals export a matching `notes.mid` for Clone Hero and YARG.
  Turning on **Mute a part on a miss** in Settings also exports each charted
  part's own audio (`guitar.ogg`, `bass.ogg`, `drums.ogg`, `vocals.ogg`), and
  reopening such an export puts the full song back together.
- **Lyrics lookup & Japanese readings:** Search LRCLIB from the vocals tab (the
  Library queue also looks lyrics up for the songs it makes vocals for),
  auto-fit pasted lyrics onto notes, and display/export Japanese lyrics as
  romaji, kana, or original kanji/kana.
- **Model licensing & privacy updates:** Fretformer 3 (Guitar, Bass, Drums),
  Vocals, the Fretformer 3 Melsplit stem model (`melsplit-1`) and the mel features (`mel-80-1`) ship
  under **Fretformer 3 Model License 1.0** (`LICENSE-MODELS.md`,
  non-commercial, "Built with Autochart"). The Diffusion beat finder
  (`md-beat-1`, by Moises AI) is CC BY-NC 4.0, the optional Beat This beat
  finder is MIT, the vocal aligner (Qwen3-ForcedAligner) is Apache 2.0, the
  Vocals models are fine-tuned from Qwen3-ASR (Apache 2.0), and the stem
  model's network code follows Music Source Separation Training (MIT); see
  `engine/licenses/model-components-attribution.txt`. Both desktop and web send
  opt-out anonymous aggregate usage counts (`Help improve Autochart`, prompted
  once on desktop after setup/update), and **Send feedback** sends a message
  you write to the developer.

### Model downloads

Fretformer 3 Guitar is the default first-run download on desktop and includes the
shared audio analysis (`melsplit-1`, `mel-80-1`, `md-beat-1`). Because those
shared components are reused, adding other parts only downloads their own
weights:

- **Fretformer 3 Guitar (default setup):** `707,805,061` bytes (~708 MB / 675 MiB)
- **Fretformer 3 Bass:** ~595 MB standalone (~291 MB extra after shared audio)
- **Fretformer 3 Drums:** ~675 MB standalone (~370 MB extra after shared audio)
- **Vocals Large (Beta, desktop-only):** ~2.15 GB standalone (~1.85 GB extra,
  includes `vocal-aligner-1`; too large for browser memory)
- **Vocals Small (Beta, desktop & web):** ~1.33 GB standalone (~1.03 GB extra,
  includes `vocal-aligner-1`)
- **Legacy models kept in Settings:** Fretformer 2 (~952 MB with Inpaint),
  Fretformer 1 (~693 MB), and Fretformer 2 Lite (~555 MB). Generating with
  Fretformer 3 Inpaint or legacy models downloads them on demand.

### Supported targets

The targets are unchanged from 0.1.0 (below): Linux x64, Windows x64 and macOS
Apple Silicon, each on the CPU with WebGPU when it starts, and the CPU when it
doesn't. See [testing status](testing-status.md) for current 0.3.0 preparation and game
compatibility status, and [install instructions](install.md) for verification
and setup steps.

---

## 0.1.0 public beta preparation

Autochart 0.1.0 is being prepared as a free hobby beta for local chart generation.
Final public packages are not yet verified. See [testing status](testing-status.md)
for development-build evidence and maintainer YARG playtesting on Linux. Clone
Hero export has automated compatibility checks but no recorded in-game playtest.
See
[installation instructions](install.md) for first-run setup and checksum
verification. Windows and macOS downloads are unsigned; macOS builds are not
notarized. Operating-system trust warnings are expected.

Generate songs from audio or add Easy, Medium, and Hard difficulties alongside
an imported Expert chart using its original timing. Preview and compare takes,
choose final difficulties, and export a song folder. Generated notes have model
quirks and length limits; read [generation tips](generation-tips.md).

Exports containing generated notes identify the generated difficulties and
preserve imported charter credit in mixed charts. See
[chart metadata](chart-metadata.md).

The chart generation model download is approximately 693 MB (661 MiB), plus
temporary installation space. Audio, exported songs, and analysis caches need
additional storage. Minimum RAM and full-song generation times are awaiting
testing on different machines; CPU generation is supported and GPU acceleration
is optional. The GitHub release description lists the machines actually tested.

| Target | Package | CPU baseline | Accelerated providers | Fallback | FFmpeg |
| --- | --- | --- | --- | --- | --- |
| Linux x64 | AppImage | Supported | WebGPU; CUDA where available | CPU on provider initialization failure | 9.0.1 |
| Windows x64 | NSIS/zip | Supported | WebGPU; CUDA where available | CPU on provider initialization failure | 9.0.1 |
| macOS Apple Silicon | DMG | Supported | WebGPU; experimental Core ML | CPU on provider initialization failure | 9.0.1 |

Linux ARM, Windows ARM, and macOS Intel are unsupported generation targets;
the app must not offer a generation setup or Generate action for them. CPU is
the supported baseline on every supported target. WebGPU is opportunistic and
requires the standalone Node runtime to initialize a Dawn adapter; when that
or another selected provider cannot initialize, Autochart reports the reason
and completes the job on CPU.

- Chart generation is delivered as one verified chart generation package: Demucs separation, Beat This timing, Fretformer transcription, and the local ONNX Runtime support files.
- Importing a Clone Hero song reuses its human-charted sync track by default: generation keeps the imported tempo map and time signatures instead of detecting timing from the audio. Switch the Advanced detector to Beat-This to detect timing instead.
- WAV generation correctly validates the cached audio copy, including mono-to-stereo normalization and repeated generation from the same file.
- CPU fallback can finish successfully when no WebGPU adapter is available; the engine drains its result events before exiting to avoid a native runtime shutdown crash.
- Browser mode can import a Clone Hero song folder through the browser picker and stores the project in IndexedDB. Generation and native filesystem export remain Electron-only.
- The highway remains a visual chart preview with note animation, transport, lyrics, and visual perspective settings; playable guitar, keyboard, HID, gamepad, scoring, and hit/miss controls are not included.
- Highway sustains remain visible through streamed chart updates, seeking clears old hit effects, and starting playback holds the preview in place until scheduled audio begins. Reduced motion disables sustain shimmer.
- The library detail panel uses a simpler background and updated export/save action layout.
- `npm run release:verify` runs package, runtime, license, path/media safety, direct engine, WebGPU parity, and packaged-generation gates before release and writes release checksums after verification.

Videos that Electron cannot decode, including HEVC phone recordings, receive a
cached compatible video preview with their rotation preserved. This applies to
new selections and saved project backgrounds. Video preparation and thumbnail
extraction run in the background so importing, opening projects, and starting
generation do not wait for conversion. Highway videos fit the full frame rather
than cropping portrait recordings to fill the stage.

FFmpeg is an LGPL build from pinned sources, with libogg/libvorbis
for Ogg export, libvpx for video conversion and dav1d for software AV1 decoding.
Release verification automatically packages its matching source
archive beside the app. Users do not need to install FFmpeg separately.
