# Clone Hero export compatibility

Originally reviewed 2026-09-21 against the Clone Hero wiki and FireFox's
chart-format specification. Updated 2026-12-10 for current formats,
checked in the exporter code and the harnesses below. Generated guitar,
bass, drums and vocals exports follow the documented formats. This is a
source and code audit plus automated export testing. No Clone Hero scan
or playthrough is recorded in this update.

## Format audit

| Area | Autochart behavior | Reference |
| --- | --- | --- |
| Song folder | Writes `notes.chart` (or `notes.mid` when sung vocals ship, or MIDI tracks the app keeps), `song.ini`, and `song.ogg`; rejects missing audio. Importing a plain folder with standard Clone Hero / YARG stems mixes them into one full song. Library save creates a song subfolder. An export with no guitar final can build its chart on a bass, drums or vocals take. | [Adding Custom Songs](https://wiki.clonehero.net/books/clone-hero-manual/page/adding-custom-songs) |
| Song file | **Song file** `.sng` in the Export and Save menus writes one file with the same contents as the song folder, `song.ini` values as its metadata. | [SngFileFormat](https://github.com/mdsitton/SngFileFormat) |
| Part stems | With **Mute a part on a miss** in Settings (off by default), each charted part also gets its own audio file (`guitar.ogg`, `bass.ogg`, `drums.ogg`, `vocals.ogg` on desktop; `.wav` names in the browser) and `song.ogg` holds the rest of the song. The game can mute a part's file on a miss. When the separation tables do not line up with the audio, the export writes the single song track instead of stems. Reopening a stem export mixes the part files back into the song audio. | [Adding Custom Songs](https://wiki.clonehero.net/books/clone-hero-manual/page/adding-custom-songs) |
| Metadata | Writes `[song]` and a nonempty `name`, flattens line breaks in values, uses milliseconds for duration, and omits optional difficulty intensity ratings. | [song.ini Guide](https://wiki.clonehero.net/books/guides-and-tutorials/page/songini-guide) |
| Chart | Uses `EasySingle` through `ExpertSingle`, resolution, BPM × 1000, integer note ticks/sustains, and conventional force/tap/open markers. Final-chart assembly retains the shared timing map. | [Chart File Format Specifications](https://docs.google.com/document/d/1v2v0U-9HQ5qHeccpExDOLJ5CMPZZ3QytPmAG5WF0Kzs/mobilebasic) |
| Drums and bass | Each part's final slots become `EasyDrums` through `ExpertDrums` and `EasyDoubleBass` through `ExpertDoubleBass` (`shared/partTracks.js`); a slot left empty ships no track, even one the imported chart had. A take on another beat map or lead-in is moved onto the final chart's by time. Drums are 4-lane pro (`N 66`–`68` cymbal marks), so `song.ini` gets `pro_drums = True` unless an imported 5-lane track is exported. AI-generated drum and bass difficulties are listed in `autochart_generated_drums` / `autochart_generated_bass` and the loading phrase. An imported 5-lane drums track keeps its orange note (`N 5`) and ships without `pro_drums`. | [Chart File Format Specifications](https://docs.google.com/document/d/1v2v0U-9HQ5qHeccpExDOLJ5CMPZZ3QytPmAG5WF0Kzs/mobilebasic) |
| Images | Preserves PNG/JPEG; converts WebP/GIF album art and backgrounds to a first-frame JPEG. | [Other Custom Content](https://wiki.clonehero.net/books/clone-hero-manual/page/other-custom-content) |
| Video | Transcodes to `video.webm` with VP8 and no audio track, including on Linux. | [Clone Hero's FFmpeg guide](https://wiki.clonehero.net/books/guides-and-tutorials/page/converting-mp4-to-webm-using-ffmpeg) |
| Video timing | Padded generated audio uses negative `video_start_time` to delay the unpadded video by the lead-in duration. | [Custom Content](https://wiki.clonehero.net/books/guides-and-tutorials/page/custom-content) |

Audio conversions produce Vorbis in Ogg. Existing `.ogg` sources without
lead-in are copied; their contents are assumed to be valid game audio. The test
checks an actual WAV-to-Vorbis export and decodes it to verify duration and
lead-in silence.

### Lead-in silence

The exported audio holds the longest lead-in any take in the project was
charted with, not only the exported take's, so the project file can bring
every take back (below). A take charted with less moves later by the
difference (`shared/chartDelay.js`): its events move by whole beats, and the
start becomes one-beat bars (`TS 1`) at a tempo that lasts exactly the
difference, followed by the chart's own first time signature and tempo, so its
bars stay aligned. `song_length` and `video_start_time` follow the audio. The
padding is the engine's cached analysis copy when it holds that lead-in, and
otherwise the song's own audio with the silence added during export, so an
export does not depend on the engine cache.

## Fixes and verification

This review fixed WebP/GIF bytes being copied unchanged or renamed to PNG,
missing `name` on blank titles, multiline INI values, and successful exports
without audio. The bundled GPL FFmpeg recipe (with x264) now includes the image codecs
needed by export. It also includes statically linked dav1d for software AV1
decoding, so AV1 backgrounds can be converted to VP8 without GPU support,
statically linked SVT-AV1 4.3.0 for AV1 video exports, and statically linked
x264 for H.264 video exports.
The original project video is retained; existing charts need no regeneration.
Conversion failures identify the source file, keep codec diagnostics in the
main-process log, and preserve any previous complete export.

For an existing development checkout, rebuild its cached runtime with
`npm run ffmpeg:prepare -- --rebuild` before testing or packaging this change.
The Linux runtime was rebuilt during this audit.

`npm run test:clone-hero-export` exercises the real exporter with the bundled
FFmpeg: all four selected difficulties, metadata, both image formats in both
roles, Vorbis bytes and decoded duration, VP9/AV1-to-VP8 conversion (8-bit WebM
and 10-bit MP4 AV1 inputs), decoding every exported frame, cache reuse, and padded
audio/video timing. `npm run test:export-stems-reopen` and
`npm run test:multitrack-import` cover reopening a stem export and standard
multitrack import/mixing. `npm run test:sng-export` checks that a desktop `.sng`
holds the same files as the folder export, reopens as the same project, and
is replaced safely. `npm run test:midi-export` and `npm run test:midi-import`
cover `notes.mid` export and import. All run in `npm run release:verify`,
the MIDI checks inside its YARG.Core gates.

The September review recorded passing export, chart interoperability,
source timing, final-chart assembly, application security, bundled audio
and FFmpeg source-integrity checks on Linux x64, as did the production UI
build. Automated checks do not establish runtime behavior on
Windows/macOS or inside Clone Hero.

## Scope limits

Existing-song import is not a lossless round trip of arbitrary Clone Hero
song folders. Import reads the chart, metadata, media and standard
multitrack audio; custom INI options beyond `delay` are not all retained.

Reopening an Autochart stem export mixes its manifest-listed part files
back into the song audio, instead of picking one stem as the mix. A plain
folder with several standard Clone Hero / YARG stems (`song.<ext>` backing,
`guitar`, `rhythm`, `bass`, `keys`, `vocals`, split `vocals_N`, `drums` or
split `drums_N`, mixed formats/case) is summed into one full song for
playback, generation and reopening; preview, crowd and unrelated audio are
left out, alternate formats of one stem are deduplicated, and a mix failure
stops the import with an error instead of opening one instrument. Other
`.chart` tracks from the imported song, such as co-op and additional keys,
are kept through export. Separate per-part editing of imported band stems
is not provided.

A folder with only `notes.mid` or `notes.midi` imports as editable takes
for the parts the app opens. Tracks the app does not open are kept for
export and the import warns about them. These limitations also matter when re-exporting
an imported song. The generated-chart checks do not certify those cases.

## Rock Band 3 saves

The Xbox 360 library save, the PS3 library save and **Export all** to CON keep
the same rule. A project's package or `songs.dta` entry is known by its
`song_id`, seeded from the project's `createdAt`, and is replaced in place under
the file and short name it has. Another project with the same title gets a free
short name (`song_2`); a package or entry Autochart didn't save is never
replaced. Saves made before that seeding are known only while the title, artist
and charter they were saved with are unchanged.

## Project file

Every export (desktop folder or `.sng`, Clone Hero / YARG library save,
browser `.sng`, ZIP or folder) also writes `autochart.json` and the exported
take's separation as mel tables, `autochart-tables-<stem set>.bin`
(`shared/projectFile.js`; tables are described in
`docs/engine-integration.md`). The games ignore these files.
`autochart.json` holds the project's takes, edits, final picks and
settings, with machine paths and browser storage keys removed, plus the
exported chart hash and lead-in. A later export replaces both files and
drops tables it does not have.

Opening such a folder ("Open a Clone Hero song" on the web, Import on the
desktop) restores the project on the folder's audio and art instead of a
single imported chart. Every take comes back with its lead-in cleared, because
the exported audio already holds it; takes made with less lead-in move later by
the difference, Inpaint history included. Exports made before this change held
only the exported take's lead-in, so takes made with more can't come back
from them, and the import says how many were left out. A
`notes.chart` whose hash differs is kept as a new take, "Edited outside
Autochart", and opens. The tables are stored as the song audio's default
separation (`engine:seedSeparation`, or OPFS in the browser), so the next run
skips separation. Tables for a stem set this install doesn't know are skipped;
tables from another mel recipe aren't used, and the song separates again. Because the exported audio is
re-encoded, the mix channel differs slightly from the original, so a seed may
not reproduce the original take exactly.

## Save performance

Project staging and exported media now request independent copy-on-write clones,
falling back to ordinary copies when the filesystem cannot clone. Export staging
skips managed files that will be replaced while retaining custom files and the
existing rollback protection.

Saves are named from the song's details, so two projects can want the same name.
Saving a project again updates that project's own export; another project's is
never replaced and the save takes the next free name: `Band - Song (Autochart)
(2)` (or `….sng`) in the songs folder, `Band - Song (2)` from **Export here** and
**Export all**. An export is a project's own when its `song.ini` marks it as an
Autochart export and `autochart.json` has the project's `createdAt`, which stays
when an export is opened again; an export without `autochart.json` has to match
by name, artist and album. Folders and files Autochart didn't make are never
touched, and a project's own `.sng` with files added to it is refused rather than
replaced. A `.sng` saved through the Export dialog is replaced when the dialog's
own replace question was answered. The browser's songs-folder save follows the
same rules. A project saved both as a folder and as a `.sng`
keeps both, and the save says the song may show twice. Refreshing saved takes parses chart data without
reloading the audio. Export cache timestamps are rounded consistently with
project copies, preventing fractional-millisecond changes from causing needless
re-encoding. The export harness verifies cache reuse with the encoder unavailable,
custom-file preservation, and isolation of edited export media from the cache.

A local Linux comparison using a synthetic 30-second 1080p/30 H.264 clip and
unchanged VP8 export settings measured median conversion time of 12.7 seconds
before the CPU-optimized FFmpeg build and 3.0 seconds after (three runs each).
A separate backend save/export comparison, including 30 seconds of WAV audio,
took 13.6 seconds before and 3.1 seconds after on its first save. Cached saves
were already fast in this small fixture (21–38 ms across both builds). These
figures exclude renderer work and are not predictions for arbitrary songs or
Mac/Windows hardware. Native Mac/Windows validation remains required.

## Remaining in-game check

1. Export a generated song, including a final chart with multiple difficulties,
   to a fresh folder inside a configured Clone Hero songs directory.
2. Use **Settings → General → Scan Songs** and check `badsongs.txt` if the scan
   reports errors. See [Scanning Songs](https://wiki.clonehero.net/books/clone-hero-manual/page/scanning-songs).
3. Play each included difficulty; check chords, sustains, forced/tap/open notes,
   synchronization, and the ending. Repeat with lead-in silence enabled.
4. Enable song backgrounds/videos and check the artwork and video timing.

Clone Hero also provides bot previews, for example:

```sh
"/path/to/Clone Hero" --song "/path/to/exported/song" --player Guitar,Expert
```

See [Chart Previews via the Command Line](https://wiki.clonehero.net/books/clone-hero-manual/page/chart-previews-via-the-command-line).
