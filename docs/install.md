# Install Autochart

Autochart is a free hobby project. See [testing status](testing-status.md) for
recorded checks and [release notes](release-notes.md) before downloading.

Download the app from this repository's
GitHub Releases page and choose the package for your computer:

| Computer | Download |
| --- | --- |
| Windows x64 | `.exe` installer, or `.zip` portable folder |
| macOS Apple Silicon (M-series) | `arm64.dmg` |
| Linux x64 | `.AppImage` |

macOS Intel, Windows ARM, and Linux ARM generation are unsupported.
[Release notes](release-notes.md) list the supported targets.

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

1. Setup asks which parts to start with. Guitar is ticked. Bass, Drums and
   Vocals are optional. Setup downloads the ticked parts with their shared
   audio analysis (Fretformer 3 Melsplit, Mel features and Diffusion beat
   finder): **707,805,061 bytes (about 708 MB / 675 MiB)** for Fretformer 3
   Guitar alone, excluding the app download. **Change location** picks
   another folder for models. The other folders are in **Settings**:
   **Clone Hero / YARG songs**, **Projects**, **Cache** and **Model files**.
2. New projects default to Fretformer 3. Optional models can download from
   **Generate** or **Settings**: **Fretformer 3 Bass** (~291 MB extra once
   shared audio is installed), **Fretformer 3 Drums** (~370 MB extra), and
   **Vocals Large** (~1.85 GB extra, desktop-only) / **Vocals Small**
   (~1.03 GB extra). Legacy guitar models download from **Settings** under
   **Older guitar models**, and appear in Generate after download:
   **Fretformer 2** (~952 MB with Inpaint), **Fretformer 1** (~693 MB), and
   **Fretformer 2 Lite** (~555 MB). Picking **Standard** under **Beat finder**
   for a Fretformer 3 part downloads **Beat This beat finder** (about
   87 MB) once. On desktop, Diffusion runs until Beat This is installed.
   Remove a model in **Settings** with its remove button. Shared files stay
   when another installed model uses them. Projects and separation caches
   require additional disk space that grows with song length and use.
3. After setup, the desktop app asks once whether to keep anonymous aggregate
   usage counts enabled (**Help improve Autochart** in **Settings**, off by
   choice at any time; see [privacy.md](privacy.md)).
4. Hardware mode defaults to **Automatic**; there is no hardware-selection step
   during setup. Change it in **Settings**: **Automatic**, **WebGPU**, **CUDA**
   (Linux only) or **CPU**. CPU generation is supported. GPU acceleration
   depends on your computer and drivers, and provider failures fall back to
   CPU. No Python installation is needed.
5. Import audio or an existing `.chart` / `notes.mid` folder. Pick a part and
   difficulty, generate a take, play or edit it, assign final slots, and
   export a song folder or a `.sng` file for Clone Hero or YARG. Parts can
   also run through the Library queue on desktop.

To add missing parts or difficulties to an existing chart or adjust speed and
lead-in silence, see [generation tips](generation-tips.md).

After setup, generation runs locally without uploading your songs. Internet
access is needed for downloading models, optional update checks, LRCLIB lyrics
lookups (from **Find lyrics**, or when a queue makes vocals),
messages you send with **Send feedback**, and anonymous usage counts when
enabled. See
[privacy.md](privacy.md).

Models download automatically from the public Autochart Hugging Face
repositories (`Dvaro/fretformer-3`, `Dvaro/autochart-audio`,
`Dvaro/autochart-vocals`, and `Dvaro/autochart-models` for legacy models) at
pinned revisions verified against the app's shipped catalog. No account or token
is required. For a custom mirror, when launching from a terminal,
`AUTOCHART_ASSETS_BASE_URL` can override the source.

CPU generation takes longer on long songs. Use a short song for your first
attempt.

## Browser version

The browser version at [app.autochart.org](https://app.autochart.org) runs
the same local engine in the page. It offers Fretformer 3 Guitar, Bass and
Drums, and Vocals Small. Models download on first use into browser storage.
Fretformer 2 and Fretformer 2 Inpaint appear after they are downloaded in
the browser. Fretformer 2 Lite is offered on devices where the browser is
likely to struggle, and after it is picked or downloaded. Vocals Large and
Fretformer 1 are desktop-only.

Export downloads a `.sng` file, or a `.zip` when Settings asks for that
format. Where the browser can write to folders, it can also save the song
folder into your Clone Hero or YARG songs folder. See
[generation tips](generation-tips.md) for generation limits that apply in
both versions.

## Known limitations and updates

Charts are generated drafts and benefit from review or note edits. The
playable highway judges your input and keeps score in the app. Clone Hero
and YARG remain the reference for the full in-game timing window and feel.

Desktop builds check signed GitHub release feeds for updates when **Check
for updates** is enabled in **Settings**. An update downloads when you
choose **Download update**. What happens next depends on the install:

| Install | Update |
| --- | --- |
| Linux AppImage | Replaces the AppImage and restarts (**Restart to update**) |
| Windows installer | Installs and restarts (**Install and restart**) |
| macOS DMG | Downloads in the app. Choose **Open installer**. Autochart closes, then drag it to Applications |
| Portable Windows ZIP, other installs | Opens the download page (**Open download page**) |

Keep your projects and model folders, and back up projects before testing a
new version. Include the app version, OS/architecture, hardware mode, and
reproduction steps when reporting a problem; attach logs only after
reviewing them for personal file paths.
