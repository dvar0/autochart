// An LRC as editable rows: { time: seconds|null, text }, the form the lyrics
// sheet's Lines view shows and writes back. The LRC text stays the single
// source of truth: rows parse out of it and edits serialize straight back.
// Header tags ([ar:..], [ti:..], [offset:..], ...) are kept as they are, at
// the top. A line with several stamps becomes several rows; a time with no
// words is a break (it ends the line before it). Enhanced <mm:ss.xx> word
// stamps stay inside a row's text untouched.

const STAMP = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
const HEADER = /^\[[a-z#]+\s*:[^\]]*\]\s*$/i;

function stampSeconds(minutes, seconds, fraction) {
  return Number(minutes) * 60 + Number(seconds) + (fraction ? Number(`0.${fraction}`) : 0);
}

// The LRC's headers (in order, as written) and its rows. Never sorts: the
// order is the file's, so editing keeps it. Blank lines inside the lyrics
// stay (an empty row someone just split off); ones at the edges go.
export function lrcRows(text) {
  const headers = [];
  const rows = [];
  for (const raw of String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.replace(/[\u200B-\u200D]/g, "").trim();
    if (!line) {
      if (rows.length) rows.push({ time: null, text: "" });
      continue;
    }
    if (HEADER.test(line)) {
      headers.push(line);
      continue;
    }
    let rest = line;
    const times = [];
    while (rest.length) {
      const m = rest.match(STAMP);
      if (!m) break;
      times.push(stampSeconds(m[1], m[2], m[3]));
      rest = rest.slice(m[0].length);
    }
    const text = rest.trim();
    if (times.length) {
      for (const time of times) rows.push({ time, text });
    } else {
      rows.push({ time: null, text });
    }
  }
  while (rows.length && rows[rows.length - 1].time == null && !rows[rows.length - 1].text.trim()) rows.pop();
  // A new last row (Enter at the end) is a line break the text ends with.
  if (rows.length && /\n[ \t]*$/.test(String(text ?? ""))) rows.push({ time: null, text: "" });
  return { headers, rows };
}

// The [mm:ss.xx] stamp of a row's time.
export function rowStamp(time) {
  // In hundredths, so 59.996 s comes out as 01:00.00, not 00:60.00.
  const cs = Math.round(Math.max(0, Number(time) || 0) * 100);
  const m = Math.floor(cs / 6000);
  const s = (cs - m * 6000) / 100;
  return `[${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}]`;
}

// A row's time as the chip shows it ("0:16.64"), or "" when untimed.
export function chipText(time) {
  if (time == null) return "";
  return rowStamp(time).slice(1, -1).replace(/^0(?=\d:)/, "");
}

// A time typed into a row: "1:02.5", "01:02.50", "[01:02.50]" or plain
// seconds ("62.5"). Null when it isn't one.
export function readTime(text) {
  const m = String(text ?? "").trim().replace(/^\[|\]$/g, "").match(/^(?:(\d{1,3}):)?(\d{1,4}(?:[.,]\d*)?)$/);
  if (!m) return null;
  const seconds = Number(m[2].replace(",", "."));
  if (!Number.isFinite(seconds) || (m[1] != null && seconds >= 60)) return null;
  return Math.round(((m[1] ? Number(m[1]) * 60 : 0) + seconds) * 100) / 100;
}

// The rows back as LRC text, headers first. An empty untimed row is a blank
// line, so a row someone just split off stays while they type into it.
export function lrcText(headers, rows) {
  const out = [...headers];
  for (const row of rows) {
    if (row.time == null) {
      const text = row.text.trim();
      if (text) out.push(text);
      else if (out.length) out.push("");
      continue;
    }
    const text = row.text.trim();
    out.push(text ? `${rowStamp(row.time)} ${text}` : rowStamp(row.time));
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  // An empty last row stays as the line break it was made with.
  const last = rows[rows.length - 1];
  if (out.length && last && last.time == null && !last.text.trim()) out.push("");
  return out.join("\n");
}

// The row being sung at `seconds`: the last row with a time at or before it
// (-1 before the first).
export function rowAtTime(rows, seconds) {
  let at = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const time = rows[i].time;
    if (time != null && time <= seconds) at = i;
  }
  return at;
}
