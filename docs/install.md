# Install Autochart

Autochart is a free hobby project. See [testing status](testing-status.md) for
current verification evidence and release notes before downloading.

Download the app from this repository's
GitHub Releases page and choose the package for your computer:

| Computer | Download |
| --- | --- |
| Windows x64 | `.exe` installer, or `.zip` portable folder |
| macOS Apple Silicon (M-series) | `arm64.dmg` |
| Linux x64 | `.AppImage` |

macOS Intel, Windows ARM, and Linux ARM generation are unsupported.
Only use platforms listed as tested in the release you download.

## Verify your download

Download `SHA256SUMS.txt` from the same release. Calculate the SHA-256 of the
installer and compare it with the line for that exact filename:

```powershell
# Windows PowerShell; substitute the downloaded filename.
Get-FileHash .\Autochart-0.3.0-win-x64.exe -Algorithm SHA256
```

```bash
# macOS
shasum -a 256 Autochart-0.3.0-arm64.dmg

# Linux
sha256sum Autochart-0.3.0-linux-x86_64.AppImage
```

The complete hash must match (letter case does not matter).

## Open the app

- **Windows:** run the installer, or extract the entire ZIP before opening
  `Autochart.exe`. These releases are unsigned. If SmartScreen shows
  “Windows protected your PC,” and you trust the verified download, select
  **More info → Run anyway**. Smart App Control or a managed computer's policy
  may prevent this override. Autochart includes the Microsoft Visual C++
  runtime files its engine needs, so a separate Visual C++ Redistributable
  install is not required.
- **macOS:** open the DMG, drag Autochart into Applications, and open it there.
  These releases have a local ad-hoc signature for bundle integrity, but no
  Apple Developer ID signature or notarization. If macOS blocks the initial
  launch, open **System Settings → Privacy & Security → Open Anyway** only if
  you trust the verified download.
- **Linux:** mark the AppImage executable in its file properties or with
  `chmod +x Autochart-0.3.0-linux-x86_64.AppImage`, then open it. If the system
  reports missing FUSE support, try launching it with
  `./Autochart-0.3.0-linux-x86_64.AppImage --appimage-extract-and-run`.
  See the [AppImage FUSE instructions](https://docs.appimage.org/user-guide/troubleshooting/fuse.html).

Do not disable system-wide security protections to install Autochart.
See [Microsoft's SmartScreen guidance](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation)
and [Apple's supported override instructions](https://support.apple.com/102445).

## First run

1. Setup downloads **Fretformer 3 Guitar** along with the shared audio analysis
   components (`melsplit-1`, `mel-80-1`, `md-beat-1`): **707,805,061 bytes
   (about 708 MB / 675 MiB)**, excluding the app download. **Change location**
   picks another folder for models; cache and export folders live in **Settings**.
2. New projects default to Fretformer 3. Optional models — **Fretformer 3 Bass**
   (~291 MB extra once shared audio is installed), **Fretformer 3 Drums**
   (~370 MB extra), **Vocals Large** (~1.85 GB extra, desktop-only) / **Vocals
   Small** (~1.03 GB extra), and legacy **Fretformer 2** (~952 MB with
   Inpaint), **Fretformer 1** (~693 MB), and **Fretformer 2 Lite** (~555 MB) —
   can be downloaded from **Settings** or straight from the **Generate** tab
   when picked. Projects and separation caches require additional disk space
   that grows with song length and use.
3. After setup, the desktop app asks once whether to keep anonymous aggregate
   usage counts enabled (**Help improve Autochart** in **Settings**, off by
   choice at any time; see [privacy.md](privacy.md)).
4. Hardware mode defaults to **Automatic**; there is no hardware-selection step
   during setup. Advanced users can change it in **Settings**. CPU generation is
   supported; GPU acceleration (WebGPU) depends on your computer and drivers,
   and provider failures fall back to CPU. No Python
   installation is needed.
5. Import audio or an existing `.chart` / `notes.mid` folder, generate any part,
   test on the built-in playable highway or tweak notes in the editor, assign
   final slots, and export a song folder for Clone Hero or YARG.

To add missing parts or difficulties to an existing chart or adjust speed and
lead-in silence, see [generation tips](generation-tips.md).

After setup, generation runs locally without uploading your songs. Internet
access is needed for downloading models, optional update checks, LRCLIB lyrics
lookups (from **Find lyrics**, or the Library queue when it makes vocals),
messages you send with **Send feedback**, and anonymous usage counts when
enabled. See
[privacy.md](privacy.md).

Models download automatically from the public Autochart Hugging Face
repositories (`Dvaro/fretformer-3`, `Dvaro/autochart-audio`,
`Dvaro/autochart-vocals`, and `Dvaro/autochart-models` for legacy models) at
pinned revisions verified against the app's shipped catalog. No account or token
is required. For a custom mirror, when launching from a terminal,
`AUTOCHART_ASSETS_BASE_URL` can override the source.

CPU generation takes longer on long songs; use a short song for your first
attempt. Release notes list the platforms and configurations tested.

## Known limitations and updates

Charts are generated drafts and benefit from review or note edits. Autochart's
playable highway helps you audition timing and patterns directly in the app,
while Clone Hero and YARG remain the reference environment for full gameplay and
scoring. The browser version runs the same local engine for Fretformer 3
parts, Vocals Small, and legacy Fretformer 2/Lite (Vocals Large is
desktop-only due to browser memory limits), but does not perform native
filesystem folder export.

Desktop builds check signed GitHub release feeds for updates when **Check for
updates** is enabled in **Settings** (AppImage and Windows installer can update
in place; DMG and portable Windows ZIP link to the release). Keep your projects
and model folders, and back up projects before testing a new version. Include
the app version, OS/architecture, hardware mode, and reproduction steps when
reporting a problem; attach logs only after reviewing them for personal file
paths.
