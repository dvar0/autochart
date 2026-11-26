const TRACK_SECTION_BY_DIFFICULTY = Object.freeze({
  easy: "EasySingle",
  medium: "MediumSingle",
  hard: "HardSingle",
  expert: "ExpertSingle",
});

// A part's track section for a difficulty: guitar ExpertSingle, drums
// ExpertDrums, bass ExpertDoubleBass.
const PART_TRACK_SUFFIX = Object.freeze({ guitar: "Single", drums: "Drums", bass: "DoubleBass" });
function partTrackSection(part = "guitar", difficulty = "expert") {
  const name = String(difficulty || "expert").toLowerCase();
  const diff = TRACK_SECTION_BY_DIFFICULTY[name] ? name : "expert";
  return `${diff[0].toUpperCase()}${diff.slice(1)}${PART_TRACK_SUFFIX[part] || PART_TRACK_SUFFIX.guitar}`;
}

// Moonscraper-style readers treat quoted metadata as raw, line-oriented text;
// they do not decode C-style escape sequences. Preserve quotes and backslashes
// verbatim, but flatten line breaks so one value cannot create a new chart line.
function normalizeChartValue(value) {
  return String(value ?? "").replace(/\r\n?|[\n\u2028\u2029]/g, " ");
}

function quotedChartField(name, value) {
  return `  ${name} = "${normalizeChartValue(value)}"`;
}

function writeChartText(noteLines, {
  title,
  artist,
  charter = "Autochart",
  genre = "",
  resolution = 192,
  offset = 0,
  syncLines = [],
  difficulty = "expert",
  // Optional structure markers: globalEvents [{tick, text}] go in [Events];
  // trackEvents [{tick, order, text}] go in the difficulty track, with notes
  // at order 1 (order 0 sorts before a tick's notes, 2 after).
  globalEvents = [],
  trackEvents = [],
  // Another part's track name (e.g. ExpertDrums) in place of the guitar one.
  track = null,
} = {}) {
  const section = track || TRACK_SECTION_BY_DIFFICULTY[String(difficulty || "expert").toLowerCase()]
    || TRACK_SECTION_BY_DIFFICULTY.expert;
  const out = [
    "[Song]",
    "{",
    quotedChartField("Name", title || "Untitled"),
    quotedChartField("Artist", artist || "Unknown Artist"),
    quotedChartField("Charter", charter || "Autochart"),
    `  Offset = ${Number.isFinite(Number(offset)) ? Number(offset) : 0}`,
    `  Resolution = ${Number(resolution) || 192}`,
    quotedChartField("Player2", "bass"),
    "  Difficulty = 0",
    "  PreviewStart = 0",
    "  PreviewEnd = 0",
    quotedChartField("Genre", genre),
    quotedChartField("MediaType", "cd"),
    quotedChartField("MusicStream", "song.ogg"),
    "}",
    "[SyncTrack]",
    "{",
  ];
  for (const line of syncLines) {
    const clean = String(line).trim();
    if (clean) out.push(`  ${clean}`);
  }
  out.push("}", "[Events]", "{");
  for (const event of globalEvents || []) out.push(`  ${event.tick} = ${event.text}`);
  out.push("}", `[${section}]`, "{");
  const trackLines = [];
  for (const line of noteLines || []) {
    if (!Array.isArray(line) || line.length < 3) continue;
    trackLines.push({ tick: Number(line[0]), order: 1, text: `N ${line[1]} ${line[2]}` });
  }
  if (trackEvents && trackEvents.length) {
    for (const event of trackEvents) trackLines.push(event);
    // Stable sort: notes keep their given order within a tick.
    trackLines.sort((a, b) => a.tick - b.tick || a.order - b.order);
  }
  for (const line of trackLines) out.push(`  ${line.tick} = ${line.text}`);
  out.push("}", "");
  return { text: cleanStarPower(out.join("\n")), noteLineCount: (noteLines || []).length };
}

const TRACK_HEADER = /^\s*\[((?:Easy|Medium|Hard|Expert)\w+)\]\s*$/;
const SECTION_HEADER = /^\s*\[.+\]\s*$/;
const PHRASE_LINE = /^(\s*)(\S+)(\s*=\s*)S\s+(\S+)(?:\s+(\S+))?(.*)$/;
const NOTE_LINE = /^\s*(\d+)\s*=\s*N\s/;

// A phrase's tick and length as whole numbers a game reads (tick >= 0, length
// >= 1), or null when there's nothing to keep: not a number, negative or empty.
function wholePhrase(tickText, lengthText) {
  const tick = Number(tickText);
  const length = Number(lengthText);
  if (!Number.isFinite(tick) || !Number.isFinite(length) || tick < -0.5 || length <= 0) return null;
  return { tick: Math.max(0, Math.round(tick)), length: Math.max(1, Math.round(length)) };
}

// One track's `S` lines. Every phrase keeps whole ticks and a length of 1 or
// more (or goes). Star power (`S 2`) also comes out sorted, with phrases that
// overlap joined and, with dropEmpty, those over no note dropped; when it
// changes, its lines are taken out and written again in tick order. A line
// already fine stays as it was. Adds to `edits` (line index -> replacement
// text, or null for a line to drop) and `inserts` (line index -> lines that
// go before it).
function cleanTrackPhrases(lines, start, end, dropEmpty, edits, inserts) {
  const notes = [];
  const phrases = [];
  for (let i = start; i < end; i++) {
    const note = lines[i].match(NOTE_LINE);
    if (note) {
      notes.push(Number(note[1]));
      continue;
    }
    const m = lines[i].replace(/\r$/, "").match(PHRASE_LINE);
    if (m) phrases.push({ index: i, indent: m[1], tickText: m[2], eq: m[3], code: m[4], lengthText: m[5], rest: m[6] });
  }
  if (!phrases.length) return;
  const hasNote = (from, to) => notes.some((tick) => tick >= from && tick < to);
  const whole = (phrase) => /^\d+$/.test(phrase.tickText) && /^\d+$/.test(phrase.lengthText || "") && Number(phrase.lengthText) > 0;
  const cr = (index) => (lines[index].endsWith("\r") ? "\r" : "");
  const lineText = (phrase, tick, length) => `${phrase.indent}${tick}${phrase.eq}S ${phrase.code} ${length}${phrase.rest}${cr(phrase.index)}`;

  for (const phrase of phrases) {
    if (phrase.code === "2") continue;
    const fixed = wholePhrase(phrase.tickText, phrase.lengthText);
    if (!fixed) edits.set(phrase.index, null);
    else if (!whole(phrase)) edits.set(phrase.index, lineText(phrase, fixed.tick, fixed.length));
  }

  const star = phrases.filter((phrase) => phrase.code === "2");
  if (!star.length) return;
  const joined = [];
  const fixed = star.map((phrase) => wholePhrase(phrase.tickText, phrase.lengthText)).filter(Boolean);
  for (const phrase of fixed.sort((a, b) => a.tick - b.tick)) {
    const last = joined[joined.length - 1];
    if (last && phrase.tick < last.tick + last.length) last.length = Math.max(last.length, phrase.tick + phrase.length - last.tick);
    else joined.push({ ...phrase });
  }
  const final = dropEmpty ? joined.filter((phrase) => hasNote(phrase.tick, phrase.tick + phrase.length)) : joined;
  const clean = star.length === final.length &&
    star.every((phrase, k) => whole(phrase) && Number(phrase.tickText) === final[k].tick && Number(phrase.lengthText) === final[k].length);
  if (clean) return;

  // Each phrase goes before the first line after its tick, else before the
  // track's closing brace.
  const first = star[0];
  let close = end;
  for (let i = end - 1; i >= start; i--) {
    if (lines[i].trim() === "}") {
      close = i;
      break;
    }
  }
  const removed = new Set(star.map((phrase) => phrase.index));
  for (const phrase of star) edits.set(phrase.index, null);
  for (const phrase of final) {
    let at = close;
    for (let i = start; i < close; i++) {
      const tick = removed.has(i) ? null : lines[i].match(/^\s*(\d+)\s*=/);
      if (tick && Number(tick[1]) > phrase.tick) {
        at = i;
        break;
      }
    }
    inserts.set(at, [...(inserts.get(at) || []), lineText(first, phrase.tick, phrase.length)]);
  }
}

/**
 * A chart's star power and other `S` phrases cleaned for the games: whole
 * ticks, lengths of 1 or more, and each track's star power in order with no
 * phrase over another. Text with nothing to fix comes back unchanged, byte
 * for byte.
 *
 * @param {string} chartText a .chart
 * @param {{ dropEmpty?: boolean }} [options] dropEmpty: also leave out star power over no note (an export's)
 * @returns {string}
 */
function cleanStarPower(chartText, { dropEmpty = false } = {}) {
  const text = String(chartText ?? "");
  if (!/=\s*S\s/.test(text)) return text;
  const lines = text.split("\n");
  const edits = new Map();
  const inserts = new Map();
  let start = -1;
  const close = (end) => {
    if (start >= 0) cleanTrackPhrases(lines, start, end, dropEmpty, edits, inserts);
    start = -1;
  };
  lines.forEach((line, i) => {
    if (!SECTION_HEADER.test(line)) return;
    close(i);
    if (TRACK_HEADER.test(line)) start = i + 1;
  });
  close(lines.length);
  if (!edits.size && !inserts.size) return text;
  const out = [];
  lines.forEach((line, i) => {
    out.push(...(inserts.get(i) || []));
    if (!edits.has(i)) out.push(line);
    else if (edits.get(i) != null) out.push(edits.get(i));
  });
  out.push(...(inserts.get(lines.length) || []));
  return out.join("\n");
}

/**
 * A chart with each track's lines in tick order (lines on one tick keep
 * their order). Some charts list a track's solo markers before its notes,
 * and YARG won't load a track whose ticks go back. Text already in order
 * comes back unchanged, byte for byte.
 *
 * @param {string} chartText a .chart
 * @returns {string}
 */
function sortTrackLines(chartText) {
  const text = String(chartText ?? "");
  const lines = text.split("\n");
  let changed = false;
  let start = -1;
  const sortTrack = (end) => {
    if (start < 0) return;
    const at = [];
    for (let i = start; i < end; i++) {
      const match = lines[i].match(/^\s*(\d+)\s*=/);
      if (match) at.push({ i, tick: Number(match[1]) });
    }
    if (at.every((item, k) => !k || at[k - 1].tick <= item.tick)) return;
    const sorted = at.map((item, order) => ({ ...item, order, line: lines[item.i] }))
      .sort((a, b) => a.tick - b.tick || a.order - b.order);
    at.forEach((item, k) => { lines[item.i] = sorted[k].line; });
    changed = true;
  };
  lines.forEach((line, i) => {
    if (!SECTION_HEADER.test(line)) return;
    sortTrack(i);
    start = TRACK_HEADER.test(line) ? i + 1 : -1;
  });
  sortTrack(lines.length);
  return changed ? lines.join("\n") : text;
}

export {
  sortTrackLines,
  TRACK_SECTION_BY_DIFFICULTY,
  PART_TRACK_SUFFIX,
  partTrackSection,
  normalizeChartValue,
  writeChartText,
  cleanStarPower,
};
