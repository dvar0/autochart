// Which export belongs to which project, and the name a save goes to. Shared by
// the desktop and browser saves. No dependencies on Node.

import { parseProjectFile } from "./projectFile.js";
import { iniToSngMetadata, sngMetadataToIni } from "./sng.js";
import { buildSongIni } from "./songIni.js";

// Exact loading phrase buildSongIni has written since the first release; exports
// made before `autochart_export` existed are recognised by it or by provenance.
const LEGACY_EXPORT_LOADING_PHRASE_RE =
  /^Contains AI-generated guitar difficulties: (?:easy|medium|hard|expert)(?:,(?:easy|medium|hard|expert))*\. Generated with Autochart(?: \(Fretformer 2 Lite\))?\.$/;

// Values of every key in the [song] section(s), ignoring comments and any
// other section, so a marker only counts where the games read metadata.
export function songIniFields(text) {
  const fields = new Map();
  let inSong = false;
  for (const rawLine of String(text).replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const section = /^\[(.*)\]$/.exec(line);
    if (section) {
      inSong = section[1].trim().toLowerCase() === "song";
      continue;
    }
    const separator = line.indexOf("=");
    if (!inSong || separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const values = fields.get(key) || [];
    values.push(line.slice(separator + 1).trim());
    fields.set(key, values);
  }
  return fields;
}

export function isAutochartExportIni(text) {
  const fields = songIniFields(text);
  // Every occurrence must agree, so a later override cannot disown the marker.
  const affirmed = (key, accept) => {
    const values = fields.get(key);
    return Boolean(values?.length) && values.every(accept);
  };
  return (
    affirmed("autochart_export", (value) => value === "1") ||
    affirmed("autochart_provenance_version", (value) => value === "1") ||
    affirmed("loading_phrase", (value) => LEGACY_EXPORT_LOADING_PHRASE_RE.test(value))
  );
}

// Name, artist and album, cleaned the way an export writes them.
function iniIdentity(ini) {
  const fields = songIniFields(sngMetadataToIni(iniToSngMetadata(ini)));
  return ["name", "artist", "album"].map((key) => String(fields.get(key)?.at(-1) || "").toLowerCase()).join("\n");
}

/**
 * Whether an Autochart export (its song.ini and autochart.json text) is of this
 * project. createdAt stays with a project when an export is opened again. An
 * export with no autochart.json (`projectJson` null) has to match by name,
 * artist and album; one whose autochart.json can't be read is no one's.
 */
export function isProjectExport(record, { ini = "", projectJson = null } = {}) {
  if (!isAutochartExportIni(ini)) return false;
  if (projectJson != null) {
    const parsed = parseProjectFile(projectJson);
    if (!parsed) return false;
    const { createdAt } = parsed.project;
    if (createdAt || record.createdAt) return createdAt === record.createdAt;
  }
  return iniIdentity(ini) === iniIdentity(buildSongIni(record.meta || {}));
}

/** `base (n)`, with base cut so the whole name stays within `maxLength`. */
export function numberedName(base, n, maxLength = Infinity) {
  if (n < 2) return base;
  const suffix = ` (${n})`;
  const stem = base.length + suffix.length > maxLength
    ? base.slice(0, maxLength - suffix.length).replace(/[\uD800-\uDBFF]$/, "").replace(/[. ]+$/, "")
    : base;
  return `${stem}${suffix}`;
}

/**
 * What two file names are compared by: some disks hand accented names back
 * decomposed, and most ignore case.
 */
export function nameKey(name) {
  return name.normalize("NFC").toLowerCase();
}

/**
 * The entry of a folder a save goes to. `nameFors` are functions from a number
 * (1: no number) to a name: the first names new saves, the others are older
 * namings still looked for. This project's own export wins, wherever its number
 * is; otherwise the lowest number that is free. Names compare by nameKey, and
 * an entry is returned as it is on disk.
 *
 * @param {object} options `entries`: the folder's names; `isOwn(name)`;
 *   `isFree(name)`: whether an existing entry can be written into anyway;
 *   `taken`: names already used in this run
 * @returns {Promise<{ name: string, own: boolean }>}
 */
export async function pickExportName({ entries, nameFors, isOwn, isFree = () => false, taken = new Set() }) {
  const used = new Set([...taken].map(nameKey));
  const present = new Map();
  for (const entry of entries) {
    const key = nameKey(entry);
    present.set(key, [...(present.get(key) || []), entry]);
  }
  for (const nameFor of nameFors) {
    const numbers = new Set([1]);
    for (const entry of entries) {
      for (const [digits] of entry.matchAll(/\d+/g)) {
        const n = Number(digits);
        if (n >= 2 && nameKey(nameFor(n)) === nameKey(entry)) numbers.add(n);
      }
    }
    for (const n of [...numbers].sort((a, b) => a - b)) {
      const key = nameKey(nameFor(n));
      if (used.has(key)) continue;
      for (const name of present.get(key) || []) {
        if (await isOwn(name)) return { name, own: true };
      }
    }
  }
  for (let n = 1; ; n += 1) {
    const name = nameFors[0](n);
    if (used.has(nameKey(name))) continue;
    const there = present.get(nameKey(name));
    if (!there) return { name, own: false };
    if (there.length === 1 && await isFree(there[0])) return { name: there[0], own: false };
  }
}

/** Runs saves one at a time, so two can't pick the same free name. */
export function createSaveQueue() {
  let last = Promise.resolve();
  return (run) => {
    const next = last.then(run);
    last = next.catch(() => {});
    return next;
  };
}
