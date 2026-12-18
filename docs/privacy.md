# Privacy

Autochart is local-first. Your songs, charts and projects never leave your device, in the desktop app or in the browser version. Both apps send a few anonymous usage counts, on by default, so we can see what works and what to fix: the desktop app asks once before the first one and has a switch in Settings (**Help improve Autochart**), the browser version has the same switch in Settings and also turns off when your browser sends Do Not Track or Global Privacy Control; see [Usage counts](#usage-counts). Neither has advertising or a cloud generation service.

## What stays on this computer

- Imported songs, audio, chart files, project manifests, album art, and background media stay in the selected project/library storage.
- Generated charts and chart-generation metadata stay in the project record.
- Reusable audio analysis, separated stems, and model/runtime files stay in the app-owned folders shown in Settings.

## Network access

Network access is limited to downloading the chart generation package files named by Autochart's shipped, pinned catalog from the public Autochart model repositories on Hugging Face, to checking for app updates, to looking up lyrics (see below for when), to sending usage counts (see [Usage counts](#usage-counts)), and to sending a feedback message when you write one (see [Feedback](#feedback)). The catalog itself ships with Autochart; setup does not fetch or trust a remote catalog. Autochart does not upload songs, project files, charts, media, diagnostics, or identifiers. The one thing it can send that you wrote yourself is a feedback message (see [Feedback](#feedback)). After the package is installed, generation runs against local model/runtime files. Links you click in the app, such as the tip link and the privacy link, open in your browser.

The model files come from the public Autochart model repositories on Hugging
Face, each pinned to a fixed commit. Downloads do not require a Hugging Face account
or token. Like any download host, Hugging Face and its delivery infrastructure
receive the connection's IP address and requested file URLs. After a model
download finishes, Autochart asks Hugging Face for one more small file
(`meta.yaml`) for each repository the download used, so each repository's
public download count goes up; it sends nothing else.

Once a day, Autochart downloads a small signed file from the latest GitHub
release to see whether a newer version is out, and the release's picture when
it has one. The request carries nothing about you, your songs or this computer
beyond what any download sends (the connection's IP address and the requested
URL). GitHub counts downloads of release files publicly; we read that count to
estimate how many copies are opened each day. Turn it off with **Check for
updates** in Settings; the update sheet's **Check now** still checks when you
ask. An update only downloads when you choose **Download update**, and its file
must match the signed checksum before it can install.

Lyrics come from LRCLIB (lrclib.net), a free lyrics database. Autochart looks
a song up there in two cases:

- when you open **Find lyrics** in the vocals tab (it searches as it opens),
  and again each time you search in it;
- when a queue is set to make vocals: each song in the queue that has no
  lyrics yet is looked up on its own, and the closest match is saved to the
  project, so the vocals run can read it. Turn vocals off in the queue's
  parts to stop these lookups. The queue's lyrics search looks up again
  when you use it. The browser version has no Library queue. A song page
  there can still queue its other parts, vocals included, and that queue
  looks lyrics up the same way. The browser queue is not restored after a
  restart, unlike the desktop queue.

Each lookup sends the song's title and artist (its file name when it has no
title), its length in whole seconds when known, or the words you type in a
search box, along with the app's name and version. Nothing else is sent: no
audio, no lyrics, no file paths. Like any website, LRCLIB receives the
connection's IP address and the requested URLs.

## Local processing

FFmpeg, ONNX Runtime, and the chart-generation engine process media locally for import, preview, analysis, generation, and export. GPU providers are local execution backends; CPU fallback is local as well.

## User control

Settings lets you choose the **Clone Hero / YARG songs**, **Projects**, **Cache** and **Model files** folders, and clear the Cache. Deleting a project affects only the selected project storage (or moves the native project directory to the operating system Trash). Autochart does not scan unrelated folders or transmit their contents.

## Browser version

The browser version runs the same engine inside the page. The song file you
pick is read in the browser and never uploaded. Models download from Hugging
Face into the browser's storage (with the same per-repository `meta.yaml`
requests after a download), separations stay in its private file storage,
and the open song lives in the tab's memory until you export it. Like any
website, the host serving the page (Cloudflare) receives the connection's IP
address and the requested URLs.

## Usage counts

Both apps send a few counts so we can see what works and what breaks, and
which models to train next. Each one is an event and a handful of coarse
fields. The server adds it to a total for that day and keeps nothing else: no
single events, no times of day, no IP addresses, no IDs or cookies, nothing
about the song, its file or its chart. Error messages are never sent: they
can name your file.

Every count carries:

- **app**: web or desktop
- **version**: the Autochart version, such as 0.3.0
- **os**: windows, mac, linux, chromeos, android, ios or other (no version)
- in the browser: **browser** (chrome, edge, firefox, safari or other, no version) and **device** (desktop or mobile)
- in the desktop app: **arch** (x64 or arm64)

The events, and what each one adds:

| Event | Also sends |
| --- | --- |
| A day with the app open (once per browser, or per install, per day) | nothing else |
| A chart started, finished or failed | the part (guitar, bass, drums or vocals), the model, and the difficulty; once it runs, WebGPU or CPU. Finished runs add the time taken (not counting waiting for another run or downloading a model) and the song's length as ranges (such as 2–5 minutes). Failed runs add the step it failed at and a fixed reason (out of memory, GPU lost, no WebGPU, download failed, file couldn't be decoded, engine crashed, storage full, other); when the file couldn't be decoded, the kind of file read from its header (such as mp3, mp4, wav), never its name |
| An Inpaint finished or failed | the part, the model, the difficulty, and WebGPU or CPU; the time as a range, or the step it failed at and a fixed reason |
| A run was cut short | generate or Inpaint, the part, the model, the step, and whether it was stopped, the tab or app was closed, or it crashed; once known, WebGPU or CPU and the song's length as a range |
| A song was exported | .sng, .zip, a songs folder or the games' library folder, and which parts went out (guitar, bass, drums, vocals) |
| A take went out in an export | the part and the difficulty it fills, and where it came from: as the model made it, hand-edited, with Inpaint areas kept, from an imported chart, or made from timed lyrics; and which model made it (none for imported and lyrics takes) |
| An edit session that changed a take | the part and difficulty, how many edits (as a range), and the take's source and model |
| A vocals run with lyrics, or a take made from lyrics with times | the language (English, Spanish, Portuguese, Japanese) and where the words came from (pasted, found on LRCLIB, an .lrc file, or none). The words themselves never leave the device |
| A model was downloaded | which model |
| Fretformer 2 Lite was offered, taken or declined | nothing else |

Turn the counts off with **Help improve Autochart** in Settings. The desktop
app asks once, before ever sending one, and unpackaged development builds
send nothing at all. No count is ever sent about the answer to that ask. To
count runs a quit, crash or closed tab cut short, each run keeps a small note
on this computer (the browser's local storage, or the desktop app's settings
folder) holding only what the count would send, and deletes it when the run
ends; a note left behind is counted once and deleted at the next start. To
count each day once, the app keeps the date it last counted. The browser's
code is `src/web/usageCounts.js`, the desktop app's is
`electron/usageCounts.cjs`, the list of events and fields is
`shared/usageEvents.js`, and the server is `cloudflare/usage-counts/`.

The number of charts made may be shown on autochart.org.

## Feedback

**Send feedback** in the app's Help and feedback menu (or the corner ask that appears once in a while after a number of exports) sends one message to the developer, when you choose to send it. What goes out:

- the message itself, and whether it is an idea, a problem or something else
- whether it came from the desktop app or the browser version
- where to reply, only if you typed one (an email or a Discord name)
- the app's language, so a reply can match it
- the Autochart version and the operating system (Linux, Windows, macOS or Browser), only while **Include version and system** is on. Turn it off and they are left out

Never sent: songs, charts, project files, file names, error messages (they can name your file), IP addresses (the server does not record them) or anything else about your computer or the song. Messages are read only by the developer, to fix and improve Autochart, and are deleted after a year. The code is public: `src/services/feedback.js` (what the app sends), `electron/feedback.cjs` (the desktop app's sender), and `cloudflare/usage-counts/worker.js` (what the server keeps).
