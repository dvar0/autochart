# GitHub release preparation

Use the verified `public-unsigned` artifacts after completing
[testing-status.md](testing-status.md) and the
[release checklist](release-checklist.md). The workflow uploads Actions
artifacts; it does not publish a GitHub Release.

## Public source snapshot

`scripts/prepare-public-source.cjs` copies only the reviewed files in
`config/public-source-files.json` into a candidate directory, with file
hashes in a separate `review.json`:

```bash
node scripts/prepare-public-source.cjs /absolute/path/to/new-review-directory
```

The destination's parent must exist; the destination itself must not. The
script refuses source symlinks and existing destinations. It installs
nothing and publishes nothing. Review and publish only the copied `source/`
folder. Read the candidate and scan for credentials, private URLs/paths,
personal media, and unexpected binaries: the hashes alone do not perform
that review. Update `config/public-source-files.json` when adding source,
tests, or assets; new files are not included automatically.

## Before the announcement

- Enable Issues and private vulnerability reporting, matching `SECURITY.md`.
- Add the selected real screenshots/demo and update the explicit source list.
- Review the README, generation tips, model/application attribution, and the
  draft below. Retain generated-difficulty labels and imported charter credit
  in example exports.
- Finish native verification and record the final artifact evidence.

## Build and publish

`<version>` below is the `package.json` version.

1. Verify the configured public model source, finish testing, and commit the
   intended release changes. The public verifier requires a clean checkout
   tagged `v<version>` while `package.json` is version `<version>`.
2. Run the native public-unsigned workflow; it builds FFmpeg and packages
   the matching sources automatically. Download each successful target's
   artifacts.
3. Keep each target's extracted Actions artifacts in its own directory. Run
   `npm run release:stage -- /new/output /linux/artifacts /windows/artifacts /mac/artifacts`.
   This checks hashes and matching source commits, then produces exactly six
   files: the four app packages, one `Autochart-<version>-sources.zip`, and
   one `SHA256SUMS.txt` (six staged downloads, plus the signed feed in step
   5). It preserves the exact source archives, individual sidecars, notices,
   and native checksum records inside the bundle. Windows source line
   endings may differ; no platform's source is discarded or rewritten.
4. Verify the output checksums. Keep native input directories as private
   build evidence. Omit unused update blockmaps from the public release. Put
   the unsigned Windows/macOS warning and opening steps in the release
   description.
5. Make the update feed: write the update window's text in a `notes.json`
   (a `sub` line, up to eight `features` and short `fixes` lines, an optional
   `headline` and `image`; the full shape is at the top of
   `scripts/make-update-feed.cjs`). Add the same text in Spanish and Brazilian
   Portuguese under `translations` (`es`, `pt-BR`); anything left out shows
   in English. Set `important` only when older versions break, since it opens
   the update window once at launch. Then run
   `AUTOCHART_UPDATE_SIGNING_KEY=/path/to/update-signing-key.pem node scripts/make-update-feed.cjs /new/output notes.json`.
   It writes `update.json` next to the downloads, signed with the key whose
   public half is in `electron/appUpdates.cjs`, and refuses a key that does
   not match. Installed copies read `releases/latest/download/update.json`,
   so the feed goes live when the release is published and marked latest.
   Keep the signing key out of every repository; without it no installed
   copy accepts another update.
6. Create a GitHub draft release from the final tag and attach those six
   files and `update.json`. Lead with direct Windows, Mac, and Linux installer
   links; put portable Windows in a secondary link. Link the source bundle
   and checksum file in a collapsible section. The bundle's manifest maps
   each download to its matching application and FFmpeg sources. GitHub
   additionally lists two automatic repository source downloads; they do not
   replace this complete source bundle.
7. Fill in the tested-machine results, remove untested platforms, check every
   download/source link, and publish when ready.

## Release description draft

<!-- Fill the tested-platform list and source asset links after the final builds.
     Copy the content below into GitHub's release description. Replace
     <version> with the release version. -->

Autochart <version> is a free hobby project that turns audio into Clone
Hero/YARG charts. Generation runs locally; songs are not uploaded. Generated
charts may need timing or note edits. Charts can also be played in the app
itself (play mode); the exported folder plays in Clone Hero or YARG as usual.

**Installation:** download the package matching your computer, verify its
hash against `SHA256SUMS.txt`, and follow the installation instructions in
the README. First-run setup offers Fretformer 3 Guitar by default (about
708 MB, from the shipped model catalog, with the other parts as additional
picks), with extra room needed for temporary files, songs, and caches. CPU
generation is supported; GPU acceleration is optional and depends on your
hardware and drivers (CUDA on Linux).

**Unsigned downloads:** Windows and macOS packages are unsigned, and macOS
packages are not notarized. SmartScreen/Gatekeeper warnings are expected.
Apple and Microsoft have not verified the publisher. Use the documented
per-app opening instructions only if you trust the verified download.

**Tested platforms and hardware:** fill in results from the machine checklist
before publication, including full-song elapsed time and any known issues.

**Source and licenses:** link `Autochart-<version>-sources.zip` beside the
installer links. It contains the exact application and FFmpeg source archives
for each platform, their notices, and checksums. The application is
AGPL-3.0-or-later. The model weights carry three regimes: the legacy
Fretformer models under CC BY-NC-SA 4.0, the Fretformer 3 components under
the Fretformer 3 Model License (`LICENSE-MODELS.md`), and the Diffusion beat
finder under CC BY-NC 4.0. Demucs and Beat This derivatives retain MIT
notices, and the vocals models are Apache-2.0 fine-tunes.

Report problems through GitHub Issues with your app version, OS, hardware
mode, and reproduction steps.
