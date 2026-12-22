# Release notes

## 0.3.2

- **Video export:** Export → Video saves the whole song or a section as an
  MP4, with the parts and difficulties you pick. Choose Discord (20 MB at
  most), Balanced (1080p) or High quality (1440p), in AV1 or H.264.
- **Rock Band 3 export (desktop):** Export for RPCS3 and
  modded PS3 with Rock Band 3 Deluxe. Camera cuts, lights and lip sync are
  included. The queue can put a whole list of songs in one pack. Xbox 360
  export, for Xenia and modded consoles, is **experimental**.
- **Rock Band import:** Open or drop Rock Band song files and packs, and pick
  the songs you want. Songs with locked audio can't be imported.
- **Export formats:** The arrow next to Export and Save lists every format.
  Star one to make it the default, or set it in Settings.
- **Windows folder protection:** Controlled folder access could block saving
  projects and exports. Autochart now works around it, and tells you if your
  projects had to move to another folder.
- **GPU crashes:** If the GPU crashes while making a chart, that run starts
  over on the CPU. It takes longer, but it finishes.
- **Mac:** Quitting could leave the app open. It now closes.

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
  models draft the entire song at once and refine weaker bars on Fretformer 3 Melsplit, a faster mel
  stem model, and the Diffusion beat finder, with
  sections, solos, star power, a live drafting board, and **Inpaint**
  (regenerating picked bars) across guitar, bass, and Pro Drums. Guitar has a
  **Notes per second** setting under **More settings**. Pro Drums writes 4-lane drums plus cymbals, 2x kick, ghost notes,
  accents, fills, and roll lanes. Vocals (Large on desktop, Small on desktop and
  web) hears singing, optionally reads pasted lyrics, writes notes and syllables,
  and aligns syllables where they are sung; a **Lyrics** tab also builds timed
  worded takes without a model.
- **Playable highway and stage audio tools:** Play through charts right on the
  stage with keyboard or controller input, slow playback from 100% down to 25%
  pitch-preserved speed, and solo or mute individual stems. Compare mode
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
  import into editable projects for the parts Autochart opens, and
  songs with sung vocals export a matching `notes.mid` for Clone Hero and YARG.
  Turning on **Mute a part on a miss** in Settings also exports each charted
  part's own audio: `.ogg` files on desktop (`guitar.ogg`, `bass.ogg`,
  `drums.ogg`, `vocals.ogg`), `.wav` files in the browser. The rest of the
  song stays in `song.ogg` on desktop and `song.wav` in the browser.
  Reopening such an export puts the full song back together. When the
  separation tables do not line up with the audio, the export writes the
  single song track instead.
- **Lyrics lookup & Japanese readings:** Search LRCLIB from the vocals tab (the
  Library queue also looks lyrics up for the songs it makes vocals for),
  auto-fit pasted lyrics onto notes, and display/export Japanese lyrics as
  romaji, kana, or original kanji/kana.
- **Model licensing & privacy updates:** Fretformer 3 (Guitar, Bass, Drums),
  Vocals, the Fretformer 3 Melsplit stem model and Mel features ship
  under **Fretformer 3 Model License 1.0** (`LICENSE-MODELS.md`,
  non-commercial, "Built with Autochart"). The Diffusion beat finder
  (by Moises AI) is CC BY-NC 4.0, the optional Beat This beat
  finder is MIT, the vocal aligner (Qwen3-ForcedAligner) is Apache 2.0, the
  Vocals models are fine-tuned from Qwen3-ASR (Apache 2.0), and the stem
  model's network code follows Music Source Separation Training (MIT); see
  `engine/licenses/model-components-attribution.txt`. Both desktop and web send
  opt-out anonymous aggregate usage counts (`Help improve Autochart`, prompted
  once on desktop after setup/update), and **Send feedback** sends a message
  you write to the developer.

### Model downloads

Fretformer 3 Guitar is the default setup download on desktop. Setup ticks
Guitar in the parts picker. It includes the shared audio analysis
(Fretformer 3 Melsplit, Mel features and the Diffusion beat finder).
Because those shared components are reused, adding other parts only
downloads their own weights:

- **Fretformer 3 Guitar (default setup):** `707,805,061` bytes (~708 MB / 675 MiB)
- **Fretformer 3 Bass:** ~595 MB standalone (~291 MB extra after shared audio)
- **Fretformer 3 Drums:** ~675 MB standalone (~370 MB extra after shared audio)
- **Vocals Large (Beta, desktop-only):** ~2.15 GB standalone (~1.85 GB extra,
  includes Vocal aligner; too large for browser memory)
- **Vocals Small (Beta, desktop & web):** ~1.33 GB standalone (~1.03 GB extra,
  includes Vocal aligner)
- **Legacy models in Settings:** Fretformer 2 (~952 MB with Inpaint),
  Fretformer 1 (~693 MB), and Fretformer 2 Lite (~555 MB). Legacy guitar
  models download from Settings, and appear in Generate after download.
- **Beat This beat finder (optional):** about 87 MB. Picking **Standard**
  under **Beat finder** for a Fretformer 3 part downloads it once.
  Fretformer 3 Inpaint runs the part's own Fretformer 3 model. It needs
  no separate download.

Models can be removed in Settings. Shared files stay when another
installed model uses them.

### Supported targets

| Target | Package | Hardware |
| --- | --- | --- |
| Linux x64 | AppImage | CPU, with WebGPU or CUDA when it starts. Falls back to CPU |
| Windows x64 | `.exe` installer or portable `.zip` | CPU, with WebGPU when it starts. Falls back to CPU |
| macOS Apple Silicon | DMG | CPU, with WebGPU when it starts. Falls back to CPU |
| Browser | Web app | CPU, with WebGPU where the browser offers it. Falls back to CPU |

Hardware mode in Settings is **Automatic**, **WebGPU**, **CUDA** (Linux
only, on desktop) or **CPU**. Linux ARM, Windows ARM and macOS Intel
generation are unsupported. See [testing status](testing-status.md) for
recorded checks and game compatibility status, and
[install instructions](install.md) for verification and setup steps.

---

## 0.2.1

- The browser version reads each song's sample rate from its header, so
  it plays songs at the right rate. It warns about audio formats browsers
  cannot decode when a song is picked.
- The separation tab reads stored tables in the browser and shows a
  cleared separation as not separated. Songs gain a cover picker, and
  export points at the difficulty picks.
- Compare shows HOPO, tap and star power marks on the first lane.
- CPU charting spends less time spinning idle threads.

## 0.2.0

Fretformer 2 became the default guitar model, with solos and sections.

- **Inpaint:** pick bars and generate those bars again.
- **Edit by hand:** move, add and delete notes on the Edit tab.
- **Spanish and Brazilian Portuguese:** pick a language in Settings, or
  let it follow your computer.
- **Library queue:** pick songs and chart them one after another.
- **Project files in exports:** a song opens again with all its takes.
- **Covers:** songs without album art get a generated cover.

Also: stems and beats show on the live board while a song gets ready,
style faders and more settings reached Generate, song folders could
drop onto the Library, Space played and paused on the Generate page,
separations took less room unless kept in Settings, exports used
square album art, and opening a project no longer showed a black
screen.

## 0.1.0

0.1.0 was the first public beta. It generated five-fret guitar charts
on desktop for Windows x64, macOS Apple Silicon and Linux x64, with
CPU fallback and WebGPU where available. The sections above supersede
it.
