// Shown once after an update, newest first, in the release window
// (components/ReleaseCard.jsx). Written for people who use the app, not the
// release notes. Most important first:
//   headline, sub   the big thing, and one line under it
//   image           optional hero picture (an imported file); else the highway
//   features        { icon, title, text, image? } as short rows; icon names
//                   come from src/icons.jsx
//   fixes           smaller changes and fixes, one line each, folded after four
//   notesUrl        where "Full release notes" goes
//   action          the window's one button; "install-model" downloads that
//                   model family right there, or say it's ready
// The update notice before updating shows the same parts from update.json.
// The text is translated where the window shows it (see src/i18n).
import { msg } from "../i18n/index.js";

export const WHATS_NEW = Object.freeze([
  {
    version: "0.3.2",
    headline: msg("Video and Rock Band 3 exports"),
    sub: msg("Share a chart as a video, or play it in Rock Band 3."),
    features: [
      { icon: "film", title: msg("Export a video"), text: msg("Pick the parts and the section you want. There's a size made to fit on Discord.") },
      { icon: "gamepad", title: msg("Rock Band 3 on PS3"), text: msg("For RPCS3 and modded PS3 with Rock Band 3 Deluxe. Xbox 360 is there too, but still experimental. Desktop only.") },
      { icon: "folder", title: msg("Import Rock Band songs"), text: msg("Open a song file or a whole pack and pick what you want. Songs with locked audio can't be imported.") },
      { icon: "star", title: msg("Choose your format"), text: msg("Click the arrow next to Export or Save, and star the format you use most.") },
    ],
    fixes: [
      msg("Windows folder protection no longer stops Autochart from saving projects and exports."),
      msg("If the GPU crashes while making a chart, Autochart starts that run over on the CPU."),
      msg("Quitting on Mac now closes the app."),
    ],
    notesUrl: "https://github.com/dvar0/autochart/releases/tag/v0.3.2",
  },
  {
    version: "0.3.1",
    headline: msg("Multitrack imports and Windows fixes"),
    sub: msg("Import a chart folder and hear the whole band, even when each part has its own audio file."),
    features: [
      { icon: "folder", title: msg("Multitrack folders"), text: msg("Autochart mixes standard Clone Hero and YARG tracks into one song. If you only heard one part before, import the folder again.") },
      { icon: "music", title: msg("Lead-in silence"), text: msg("Vocals and instruments now stay in sync with the audio when you preview, edit or compare takes with different lead-ins.") },
      { icon: "gamepad", title: msg("Scroll in Compare"), text: msg("Scroll over any lane to pause and move all takes together, one beat at a time.") },
    ],
    fixes: [
      msg("On Windows, pausing a song could prevent a project from saving or moving to the trash."),
      msg("Autochart now includes the Visual C++ files needed to start chart generation on Windows."),
    ],
    notesUrl: "https://github.com/dvar0/autochart/releases/tag/v0.3.1",
  },
  {
    version: "0.3.0",
    headline: msg("Fretformer 3 is here"),
    sub: msg("Guitar, bass, Pro Drums and vocals, charted faster and all at once."),
    features: [
      { icon: "music", title: msg("Bass, Pro Drums and vocals"), text: msg("Chart bass, Pro Drums with cymbals and fills, and pitched vocals with lyrics.") },
      { icon: "bolt", title: msg("Faster, tighter charts"), text: msg("Watch Fretformer 3 draft the whole song live with sharper timing.") },
      { icon: "gamepad", title: msg("Playable highway"), text: msg("Play charts with a keyboard or controller, slow down to 25%, and solo stems.") },
      { icon: "pencil", title: msg("Redesigned editors"), text: msg("Edit guitar, bass, drums and vocals with copy, paste, loops and sections.") },
      { icon: "queue", title: msg("Full-band queue"), text: msg("Queue any mix of parts across songs, or add other parts while one runs.") },
      { icon: "folder", title: msg("MIDI import and export"), text: msg("Import notes.mid songs and export sung vocals for Clone Hero and YARG.") },
    ],
    fixes: [
      msg("Find lyrics in the vocals tab and pick romaji, kana or kanji for Japanese."),
      msg("Download missing instrument models right from Generate, or manage them in Settings."),
      msg("Importing a song folder keeps every instrument and difficulty."),
      msg("Star power, solos, fills and sections export cleanly across difficulties."),
      msg("Pending edits save on close, and interrupted saves recover on next launch."),
      msg("Fretformer 1 and Fretformer 2 stay available in Settings whenever you want them."),
    ],
    notesUrl: "https://github.com/dvar0/autochart/releases/tag/v0.3.0",
    action: { kind: "install-model", familyId: "fretformer-3-guitar", packId: "fretformer-3-guitar" },
  },
  {
    version: "0.2.0",
    headline: msg("Fretformer 2 is here"),
    sub: msg("Better charts that follow the melody, with solos and sections. Up to 4× faster."),
    features: [
      { icon: "spark", title: msg("Inpaint"), text: msg("Pick some bars and generate just those again.") },
      { icon: "pencil", title: msg("Edit by hand"), text: msg("Move, add and delete notes on the Edit tab.") },
      { icon: "globe", title: msg("Now in Spanish and Portuguese"), text: msg("Pick a language in Settings, or let it follow your computer.") },
      { icon: "queue", title: msg("Chart a whole list"), text: msg("Pick songs in the Library and they chart one after another.") },
      { icon: "music", title: msg("Tighter timing"), text: msg("Beats land on the drums far more often. Old takes keep theirs.") },
      { icon: "folder", title: msg("Projects come back"), text: msg("Exports carry the project, so a song opens again with all its takes.") },
      { icon: "image", title: msg("Covers for every song"), text: msg("Songs without album art get one of their own.") },
    ],
    fixes: [
      msg("Watch the stems and beats come in while a song gets ready."),
      msg("Style faders and more settings on Generate."),
      msg("Drop song folders on the Library to bring them in."),
      msg("Space plays and pauses on the Generate page."),
      msg("Separations take far less room. Keep separated stems in Settings keeps them."),
      msg("Exports use square album art."),
      msg("Opening a project no longer shows a black screen."),
      msg("The Library shows what's selected in light mode again."),
    ],
    notesUrl: "https://github.com/dvar0/autochart/releases/tag/v0.2.0",
    action: { kind: "install-model", familyId: "fretformer-2", packId: "fretformer-2" },
  },
]);

function versionParts(value) {
  return String(value || "").split("-")[0].split(".").map((part) => Number(part) || 0);
}

function compare(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0) ? -1 : 1;
  }
  return 0;
}

// Entries after `since`, up to and including `current`.
export function whatsNewBetween(since, current) {
  return WHATS_NEW.filter((entry) => compare(entry.version, since) > 0 && compare(entry.version, current) <= 0);
}
