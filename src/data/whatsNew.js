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
    version: "0.3.0",
    headline: msg("Fretformer 3 is here"),
    sub: msg("Full-band charting for guitar, bass, drums and vocals, drafted all at once and much faster."),
    features: [
      { icon: "music", title: msg("Bass, Pro Drums and Vocals"), text: msg("Generate bass, Pro Drums with cymbals, ghost notes and fills, and pitched vocals with lyrics, plus timed lyrics takes.") },
      { icon: "bolt", title: msg("Faster model and sharper timing"), text: msg("Fretformer 3 uses Melsplit, a faster stem model, and a Diffusion beat finder. Watch the whole song draft live, and set guitar's notes per second in More settings.") },
      { icon: "gamepad", title: msg("Playable highway"), text: msg("Test charts right on the stage with a keyboard or controller, slow playback down to 25% without changing pitch, and solo or mute stems.") },
      { icon: "pencil", title: msg("Redesigned editors"), text: msg("Dedicated editors for guitar, bass, drums and vocals with Copy, Paste and Duplicate, loop markers, song sections, and highway clicking.") },
      { icon: "queue", title: msg("Full-band queue"), text: msg("Queue any mix of guitar, bass, drums and vocals across songs, or queue the other parts right from a song page while one runs.") },
      { icon: "folder", title: msg("MIDI import and export"), text: msg("Import songs with a notes.mid file, and export sung vocals as notes.mid for Clone Hero and YARG. Turn on Mute a part on a miss in Settings to export each part's audio on its own.") },
      { icon: "globe", title: msg("Lyrics lookup and Japanese readings"), text: msg("Find lyrics from LRCLIB inside the vocals tab, fit words to notes automatically, and switch Japanese vocals between romaji, kana and kanji.") },
    ],
    fixes: [
      msg("Models are organized by instrument in Settings, and missing parts can download right from Generate."),
      msg("Importing a song folder keeps every instrument and difficulty."),
      msg("Exported star power, solos, fills and song sections carry across difficulties cleanly in Clone Hero and YARG."),
      msg("Compare mode runs on one WebGL canvas for smoother playback, and drops to half rate automatically if frames slip."),
      msg("Closing the app saves pending edits, and interrupted project saves recover from backup on next launch."),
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
