<p align="center">
  <img src="public/app-icon.png" width="88" alt="">
</p>

<h1 align="center">Autochart</h1>

<p align="center">
  Make full-band charts for YARG and Clone Hero from any song.<br>
  Guitar, bass, Pro Drums, and vocals — running free on your own computer.
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/drums-dark.png">
    <img src="docs/screenshots/drums-light.png" width="49%" alt="Editing a Pro Drums chart with snares, cymbals, and kicks on the drum roll">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/vocals-dark.png">
    <img src="docs/screenshots/vocals-light.png" width="49%" alt="Editing pitched vocal notes and lyrics over the vocal waveform">
  </picture>
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/queue-dark.png">
    <img src="docs/screenshots/queue-light.png" width="49%" alt="A full-band queue charting guitar, drums, bass, and vocals across songs">
  </picture>
</p>

Import a song, pick an instrument and difficulty, and Autochart's models write
charts for guitar, bass, Pro Drums, and pitched vocals with words while you
watch. Play them on the playable highway, fix notes in dedicated editors,
and export a song folder ready to play. Already have a chart that's missing a
part or difficulty? Import a `.chart` or `notes.mid` song folder and generate
what it's missing.

- **Full-band charting:** five-fret guitar and bass (Easy, Medium, Hard, Expert), Pro Drums with cymbals, ghost notes, accents and fills, plus Beta pitched vocals with words (or timed lyrics takes)
- **Fill in missing parts or difficulties** on an existing `.chart` or `notes.mid` song, using its original timing
- **Playable highway** with keyboard or controller: real play with hits, misses, score and combo, **speed control down to 25%** without changing pitch, and **stem solo/mute**
- **Compare takes**, **inpaint** the bars you don't like (guitar, bass, and Pro Drums), or **edit notes, drums, and lyrics** in dedicated editors with Copy, Paste, and Duplicate
- **Full-band Library queue:** queue any mix of parts across songs, or queue the remaining parts from a song page while one runs
- **Find lyrics** via LRCLIB, fit words automatically, and switch Japanese vocals between romaji, kana, and kanji
- **Export for Clone Hero and YARG**, including `notes.mid` for sung vocals and, when **Mute a part on a miss** is on in Settings (off by default), one audio file per charted part
- **Keep a library** with album art and image or video backgrounds
- **In English, Spanish, and Brazilian Portuguese**
- **Local generation.** No account, no song uploads, works offline after model download

> [!NOTE]
> Autochart is in beta. Download it from the [Releases](../../releases) page.

## Download

| System | File |
| --- | --- |
| Windows (x64) | `.exe` installer, or portable `.zip` |
| macOS (Apple Silicon) | `.dmg` |
| Linux (x64) | `.AppImage` |

On first launch, setup asks which parts to start with. Guitar is ticked.
Bass, Drums and Vocals are optional. Setup downloads the ticked parts with
their shared audio analysis: Fretformer 3 Guitar alone is **about 708 MB**.
Fretformer 3 Bass and Drums and the Vocals models download from Generate
or Settings. Older Fretformer 1 and 2 guitar models download from **Settings**
under **Older guitar models**, and appear in Generate after download.
Picking **Standard** under **Beat finder** for a Fretformer 3 part downloads
**Beat This beat finder** (about 87 MB) once. No Python or accounts needed.
Intel Macs and ARM versions of Windows and Linux aren't supported.

A browser version runs at [app.autochart.org](https://app.autochart.org)
with the same local engine for Fretformer 3 parts and Vocals Small.
Vocals Large and Fretformer 1 are desktop-only. The browser exports a
`.sng` or `.zip` download, and can save a song folder where the browser
supports folder writing. See [install](docs/install.md).

The builds aren't signed, so your system may warn you the first time you open
the app:

<details>
<summary><b>Windows:</b> "Windows protected your PC"</summary>
<br>

Click **More info → Run anyway**. If you downloaded the ZIP, extract the whole
folder before opening `Autochart.exe`.
</details>

<details>
<summary><b>macOS:</b> "Autochart can't be opened"</summary>
<br>

Drag Autochart into Applications and open it from there. If macOS blocks it, go
to **System Settings → Privacy & Security** and click **Open Anyway**.
</details>

<details>
<summary><b>Linux:</b> the AppImage won't start</summary>
<br>

Make it executable with `chmod +x Autochart-*.AppImage`. If it complains about
FUSE, run it with `--appimage-extract-and-run`.
</details>

<details>
<summary>Checking your download</summary>
<br>

Each release includes `SHA256SUMS.txt`. Compare it against `sha256sum` (Linux),
`shasum -a 256` (macOS), or `Get-FileHash` (Windows PowerShell).
</details>

## How to use it

1. **Import** an audio file, or a song folder with a `notes.chart` or `notes.mid`.
2. **Pick a part and difficulty** and click **Generate chart** (or download the part's model right there if it isn't installed yet; older guitar models download in Settings first). Watch notes draft live on the board.
3. **Play and edit.** Play the take on the playable highway, slow down tricky spots, compare takes side by side, and clean up notes, drums, or vocals syllables in the Edit tab.
4. **Export** a song folder or one `.sng` file (or save straight to your YARG / Clone Hero songs folder) and play it in-game.

## Tips

- **Song starts right away?** If an instrument comes in at 0:00, try adding a
  second or two of **Lead-in silence**. The opening often comes out cleaner.
- **Not feeling a take? Generate another.** Every take comes out different, so
  it's worth trying two or three.
- **The Style faders and Notes per second only nudge the model.** Speed, Chords,
  HOPOs and the rest guide the chart without forcing exact counts; leaving them
  on Auto is fine.
- **One part came out wrong?** Pick those bars on the **Inpaint** tab (guitar, bass, or Pro Drums) and
  generate those bars again, or fix notes directly on the roll or highway.
- **Adding a part or difficulty to an existing chart?** Leave timing on **Imported
  chart sync** so the new part lines up with the original.
- **Long songs on Fretformer 1:** it stops after about 1,280 beats (roughly
  10 minutes at 128 BPM). Fretformer 2 and 3 chart a long song a stretch at a
  time, so the whole song gets notes.
- **On CPU, start with a short song.** Generation is faster on a GPU.
- **Play it on the highway first.** The highway judges your input and keeps
  score, so awkward notes show up fast. YARG or Clone Hero still sets the
  final in-game timing window and feel, so check the export there too.

More in [generation tips](docs/generation-tips.md).

## FAQ

<details>
<summary><b>What kind of computer do I need?</b></summary>
<br>

Any supported system can generate on the CPU. A GPU makes it faster: Autochart
uses WebGPU on Windows, Linux and Mac. On Linux, **Automatic** can pick CUDA
for an NVIDIA card, and CUDA is a selectable mode there. If the GPU doesn't
work out, it falls back to the CPU. You can change hardware mode in
**Settings**.

Leave room for the setup download for the parts you tick (Guitar alone:
**about 708 MB**, expanding to ~800 MB on disk) plus any optional Bass,
Drums, Vocals, Beat This beat finder, or legacy models you download, along
with your songs and stem caches.
</details>

<details>
<summary><b>Does it upload my music?</b></summary>
<br>

No. Your songs, charts, and audio processing stay on your computer. Network
access goes only to Hugging Face to download model files, GitHub Releases for
optional app update checks, LRCLIB to look up lyrics (when you open **Find
lyrics** on the vocals tab, or when a queue makes vocals for a song),
the developer's server when you send a message with **Send feedback**, and
opt-out anonymous aggregate usage counts (which you can turn off at any time
in **Settings → Help improve Autochart**, and which the desktop app asks about
once before sending any). Links you click in the app open in your browser.
Lyrics lookups send only the song's title, artist and length. See
[privacy](docs/privacy.md).
</details>

<details>
<summary><b>What can't it do yet?</b></summary>
<br>

- Pitched vocals with lyrics are in beta, and Vocals Large is desktop-only.
- Inpaint (regenerating picked bars) is available for guitar, bass, and Pro Drums with a downloaded model (not vocals).
- Five-fret keys, rhythm/coop guitar, and vocal harmonies aren't generated yet. Imported tracks Autochart does not edit are kept through import and export.
- Fretformer 1 stops after about 1,280 beats, so a long song's ending can be left empty.
- Generated charts are drafts and still benefit from human review and cleanup.
</details>

<details>
<summary><b>Are exported charts marked as generated?</b></summary>
<br>

Yes. Autochart is listed as the charter, and `song.ini` notes which parts and
difficulties were generated. If you import someone else's chart, their credit is kept. See
[chart metadata](docs/chart-metadata.md).
</details>

<details>
<summary><b>How does it work?</b></summary>
<br>

All models run locally through ONNX Runtime:

1. **Fretformer 3 Melsplit**, a fast mel stem model, separates the song for audio analysis and stem playback.
2. The **Beat finder** (**Diffusion** by default on Fretformer 3, or **Standard** Beat This) finds the beats and tempo map.
3. **Fretformer 3** masked-diffusion models draft guitar, bass, and Pro Drums beat by beat (with sections, solos, and star power), while **Qwen3**-based vocals + forced-aligner models hear the singer and place lyrics on notes. Legacy Fretformer 1 & 2 (with Demucs) also stay available in Settings.

See the [engine docs](docs/engine-integration.md).
</details>

## Building from source

You'll need Node 24 and the build tools for FFmpeg
([details](docs/ffmpeg-source-status.md)).

```bash
npm ci
npm run ffmpeg:prepare
npm run electron:dev
```

To package, run `npm run dist:linux`, `dist:win`, or `dist:mac` on that system.
See [development](docs/development.md) for the rest.

## Feedback

Found a bug, or a song that charts badly? [Open an issue](../../issues) with
your OS, the app version, and what happened. Screenshots help. See
[contributing](CONTRIBUTING.md) and [security](SECURITY.md).

## License

- **App:** [AGPL-3.0-or-later](LICENSE)
- **Model weights** (downloaded in setup): Fretformer 3, Vocals and
  Melsplit are under the [Fretformer 3 Model License 1.0](LICENSE-MODELS.md)
  (non-commercial use only, "Built with Autochart"); Fretformer 1 & 2 stay
  under CC BY-NC-SA 4.0.
- **Your charts are yours.** Autochart claims no rights over what you generate.

Third-party model credits: [Demucs](https://github.com/facebookresearch/demucs)
and [Beat This](https://github.com/CPJKU/beat_this) (MIT), the
[`md_beat_this`](https://github.com/fosfrancesco/md_beat_this) beat tracker by
Foscarin, Korzeniowski and Vogl / Moises AI (CC BY-NC 4.0),
Qwen3-ASR and Qwen3-ForcedAligner-0.6B by Alibaba Cloud (Qwen team, Apache
2.0), and Music Source Separation Training by Roman Solovyev / ZFTurbo (MIT).
Full credits are in the [third-party notices](docs/third-party-notices.md).
