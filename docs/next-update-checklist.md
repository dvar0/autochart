# Before Publishing the Next Update

Checks for changes made since the last public release (0.2.1) that go out in
0.3.0. Clear every item before publishing, then delete the section once the
update ships. The general release gates are in
[release-checklist.md](release-checklist.md).

## Models on Hugging Face

The Fretformer 3, Vocals and shared audio components are in
`engine/catalog.json`, pinned to the `audio`, `f3` and `vocals` uploads (see
[huggingface-release.md](huggingface-release.md)). The repos stay private until
the release, so setup can't download from them before then:

- [x] `uv run scripts/prepare-huggingface.py --catalog --check` passes.
- [x] Prepare and audit each payload (`autochart-audio`, `fretformer-3`,
  `autochart-vocals`), review it, and upload it.
- [x] Pin each upload with `--catalog --revision <repo>=<commit sha>` and commit
  the catalog.
- [ ] Make the three repos public.
- [ ] `npm run smoke:generate -- --wipe` and the release gates download from the
  pinned revisions.

## Usage counts and feedback

- [ ] Redeploy `cloudflare/usage-counts` **before** the release ships
  (`npx wrangler deploy --config cloudflare/usage-counts/wrangler.toml`): an old
  Worker drops the new events, fields and `/api/feedback`.
- [ ] **Send feedback** from the desktop app and the browser version: the
  message arrives, and a second quick one is refused by the rate limit.
- [ ] The feedback card comes after 5 exports, top right, and shows at most
  twice. The coffee card comes once, after 10, never in the same session as the
  feedback card, and its button opens the Ko-fi page.

## First-run setup

- [ ] Clean install on each platform: setup offers **Fretformer 3 Guitar**
  (707,805,061 bytes with the shared audio parts) and the other parts as
  picks, downloads, and opens Generate on Fretformer 3.
- [ ] Picking Bass or Drums as well only adds their own files.
- [ ] Quit during the download and reopen: it offers **Finish download** and only
  fetches what's missing.

## Updating from 0.2.1

- [ ] What's new opens once with the 0.3.0 entry, and its button downloads
  Fretformer 3 Guitar.
- [ ] Projects from 0.2.1 open, play and export as before, and keep their
  Fretformer 1 or 2 takes. New projects start on Fretformer 3.
- [ ] Fretformer 1, 2 and 2 Lite stay in Settings and still generate.
- [ ] Publish `update.json` with the release (see
  [github-release.md](github-release.md)); a 0.2.1 build shows the rail notice
  and installs the update on each platform.

## Parts

- [ ] Generate bass, Pro Drums, Vocals Small and Vocals Large (desktop) on a few
  songs, on WebGPU and on the CPU. Vocals Small also runs in the browser.
- [ ] The Library queue makes every part for several songs, looks up lyrics on
  LRCLIB for the songs it makes vocals for, and Stop stops it.
- [ ] The vocals Lyrics tab makes a timed take from LRCLIB lyrics and from an
  `.lrc` file.
- [ ] Inpaint redoes picked bars on guitar, bass and Pro Drums.
- [ ] Guitar's **Notes per second** setting (More settings) changes the density;
  bass, drums and vocals runs never send it.

## Export and import

- [ ] A song with sung vocals exports a `notes.mid`; it loads in YARG and Clone
  Hero with every part, and the lyrics show.
- [ ] Turn on **Mute a part on a miss**, export, and play in YARG: the part goes
  quiet on a miss. Reopen that export in Autochart: the song plays in full
  (the parts' own files are mixed back in), and its stems come back.
- [ ] Import a song folder with only a `notes.mid`: every instrument and
  difficulty comes in, and exporting it again keeps the parts Autochart can't
  edit.
- [ ] Export while editing the same song: the export finishes, and the edit is
  still there afterwards.

## Saving

Project saves now hard-link the song's audio, art and background into the new
copy instead of copying them (a copy is the fallback).

- [ ] Projects in a songs folder on NTFS (Windows), APFS (macOS), ext4 and an
  exFAT USB drive: saving stays quick, and the project opens again after the app
  restarts.
- [ ] Delete a song from the Library while it's open in a tab: the tab closes.
  Deleting a song that's being charted is refused.

## Settings

- [ ] Delete Fretformer 1, Fretformer 2 (its Inpaint model goes with it) and a
  Fretformer 3 part from Settings: the dialog shows the space it frees, the
  other models still generate, and projects keep their takes.
- [ ] Delete the model **New projects start with** uses: the pick moves to
  another downloaded model.
- [ ] With songs waiting in the Library queue for a model, deleting it is
  refused until they finish.
- [ ] Performance shows CUDA only on Linux; a saved CUDA setting on Windows or
  macOS runs on WebGPU.
- [ ] **Buy me a coffee** in the rail opens the Ko-fi page in the browser
  (desktop and browser version).

## Play mode

- [ ] Play guitar, bass and drums with the keyboard and a controller; a MIDI
  drum kit works for drums.
- [ ] Speed (25 to 100%) keeps the pitch, with stems playing.

## Known leftovers, decide before or after this update

- Fretformer 1 still stops after about 1,280 beats; Fretformer 2 and 3 chart
  longer songs a stretch at a time.
- Inpaint with a deleted model says to download it in Settings instead of
  offering the download in place, as Generate does.
- On a phone the browser version's top bar scrolls sideways to reach Help, the
  coffee link and the theme.
