import { getAutochartBridge } from "./runtimeBridge.js";

// Song lyrics from LRCLIB (https://lrclib.net), a free community lyrics
// database: plain and, for many songs, timed lines (LRC). The desktop app asks
// through the main process (electron/lyricsLookup.cjs), which names the app in
// User-Agent; the browser version asks directly and names it in the
// Lrclib-Client header, since pages can't set User-Agent. Either way, one
// request at a time.

const HOST = "https://lrclib.net";
const VERSION = typeof __AUTOCHART_VERSION__ === "string" ? __AUTOCHART_VERSION__ : "";
const CLIENT = `Autochart${VERSION ? ` v${VERSION}` : ""} (https://github.com/dvar0/autochart)`;
// A result this close to the song's length is the same recording, near enough.
export const SAME_LENGTH_SECONDS = 3;

// error.code: "offline", "busy" (error.retryAfter: seconds) or "failed".
function lookupError(code, retryAfter = 0) {
  const error = new Error(code === "offline" ? "Couldn't reach LRCLIB." : code === "busy" ? "LRCLIB is busy." : "LRCLIB didn't answer.");
  error.code = code;
  error.retryAfter = retryAfter;
  return error;
}

let browserChain = Promise.resolve();
let browserBusyUntil = 0;

async function browserRequest(name, params) {
  if (Date.now() < browserBusyUntil) throw lookupError("busy", Math.ceil((browserBusyUntil - Date.now()) / 1000));
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
  }
  let response;
  try {
    response = await fetch(`${HOST}/api/${name}?${query}`, {
      headers: { "Lrclib-Client": CLIENT },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw lookupError("offline");
  }
  if (response.status === 404) return name === "get" ? null : [];
  if (response.status === 429) {
    const seconds = Math.min(600, Math.max(1, Number(response.headers.get("retry-after")) || 30));
    browserBusyUntil = Date.now() + seconds * 1000 * (1 + Math.random() * 0.3);
    throw lookupError("busy", seconds);
  }
  if (!response.ok) throw lookupError("failed");
  try {
    return await response.json();
  } catch {
    throw lookupError("failed");
  }
}

async function request(name, params) {
  const bridge = getAutochartBridge()?.lyrics;
  if (bridge?.request) {
    const answer = await bridge.request(name, params);
    if (!answer?.ok) throw lookupError(answer?.code || "failed", answer?.retryAfter || 0);
    return answer.data;
  }
  const run = browserChain.then(() => browserRequest(name, params));
  browserChain = run.catch(() => {});
  return run;
}

// An LRCLIB record -> what the app shows and keeps. `text` is the timed
// lines when there are any (the vocals model and Fit both read LRC), else
// the plain ones.
function readRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const synced = typeof raw.syncedLyrics === "string" ? raw.syncedLyrics.trim() : "";
  const plain = typeof raw.plainLyrics === "string" ? raw.plainLyrics.trim() : "";
  return {
    id: String(raw.id ?? ""),
    title: String(raw.trackName || raw.name || ""),
    artist: String(raw.artistName || ""),
    album: String(raw.albumName || ""),
    durationSec: Number(raw.duration) || 0,
    instrumental: Boolean(raw.instrumental) && !synced && !plain,
    text: synced || plain,
    plain: plain || synced.replace(/^(?:\s*\[[^\]]*\])+/gm, "").trim(),
    timed: Boolean(synced),
  };
}

function wordsKey(record) {
  return record.plain.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function lengthOff(record, durationSec) {
  return durationSec > 0 && record.durationSec > 0 ? Math.abs(record.durationSec - durationSec) : Infinity;
}

export function sameLength(record, durationSec) {
  return lengthOff(record, durationSec) <= SAME_LENGTH_SECONDS;
}

// Results with the same words are one result (LRCLIB often has a song once
// per album it's on): the timed copy, then the one nearest the song's
// length, is kept. Ordered by how near they are to the song's length, with
// instrumental listings last.
function tidy(records, durationSec, firstId = "") {
  const byWords = new Map();
  for (const record of records) {
    if (!record) continue;
    const key = record.instrumental ? `instrumental:${record.title.toLowerCase()}:${record.artist.toLowerCase()}` : wordsKey(record);
    if (!key) continue;
    const kept = byWords.get(key);
    const better = !kept
      || (record.id === firstId && kept.id !== firstId)
      || (kept.id !== firstId && record.timed && !kept.timed)
      || (kept.id !== firstId && record.timed === kept.timed && lengthOff(record, durationSec) < lengthOff(kept, durationSec));
    if (better) byWords.set(key, { ...record, copies: (kept?.copies || 0) + 1 });
    else kept.copies += 1;
  }
  const list = [...byWords.values()];
  // Without the song's length, the words most copies share come first.
  const rank = (record) => (record.id === firstId ? -1
    : record.instrumental ? 1e9
      : durationSec > 0 ? Math.min(lengthOff(record, durationSec), 1e8) : -record.copies / 1000);
  return list
    .map((record, index) => ({ record, index }))
    .sort((a, b) => rank(a.record) - rank(b.record) || a.index - b.index)
    .map(({ record }) => record);
}

// Words in a bracket, or a " - " / " | " part, that say what kind of upload
// it is rather than what the song is called: "(Official Video)", "[Lyrics]",
// "(Video Oficial)", "| 4K", "(feat. X)", "(Remastered 2011)"... Live and
// remix versions keep their words: they're other recordings.
const UPLOAD_WORDS = /\b(?:official|oficial|video|vídeo|videoclip|clip|audio|áudio|lyrics?|letras?|lyric video|visuali[sz]ers?|hd|hq|4k|8k|1080p|720p|m\/?v|remaster(?:ed|izado)?|explicit|full song|feat|ft|featuring|prod|with lyrics|con letra|com letra|subtitulad[oa]|legendad[oa]|sub(?:s|titles)?|topic|vevo)\b|\b(?:feat|ft|prod)\./iu;
// A YouTube video id, as downloaders add it to file names: "[dQw4w9WgXcQ]".
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
// "Unknown" and the like are placeholders, not an artist to search for.
const NO_ARTIST = /^\s*(?:unknown|unknown artist|various|various artists|artista desconocido|artista desconhecido)?\s*$/iu;

function squash(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function sameName(a, b) {
  const norm = (text) => String(text || "").toLowerCase().normalize("NFD").replace(/[^\p{L}\p{N}]+/gu, "");
  return Boolean(norm(a)) && norm(a) === norm(b);
}

// Words that only say what kind of upload something is.
const UPLOAD_ONLY = new Set(("official oficial music musical video vídeo videoclip clip audio áudio lyric lyrics letra letras "
  + "visualizer visualiser visual hd hq 4k 8k mv m/v remaster remastered remasterizado remasterizada explicit stream full "
  + "song with con com sub subs subtitulado subtitulada legendado legendada topic vevo").split(" "));

// A " - " / " | " part made only of upload words (and years): "Official
// Video", "Remastered 2009", "Official Audio Stream".
function onlyAboutUpload(part) {
  const words = part.toLowerCase().split(/[^\p{L}\p{N}/]+/u).filter(Boolean);
  return words.length > 0 && words.every((word) => UPLOAD_ONLY.has(word) || /^(?:19|20)\d\d$/.test(word) || /^\d{3,4}p$/.test(word));
}

// "Song Official Video" with no brackets: two upload words or more at the
// end, one of them saying what it is (so a song called "Radio Video" keeps
// its name).
function dropUploadTail(part) {
  return part.replace(
    /(?:\s+(?:official|oficial|music|lyrics?|letra|video|vídeo|videoclip|audio|áudio|visuali[sz]er|visual|hd|4k|stream)){2,}\s*$/iu,
    (tail) => (/\b(?:video|vídeo|videoclip|audio|áudio|lyrics?|letra|visuali[sz]er|visual)\b/iu.test(tail) ? "" : tail)
  );
}

// Upload junk out of a title: bracketed parts about the upload (and a year
// right after one), a downloader's video id, "ft. Someone", and " - " / " | "
// parts only about the upload.
function cleanTitle(text) {
  const title = String(text || "")
    // A file name's " - " that turned into spaces when it was read.
    .replace(/(\S)\s{3,}(\S)/g, "$1 - $2")
    .replace(/\s+/g, " ")
    // File names turn brackets into underscores: "Song _Video Oficial_".
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, "$1($2)")
    .replace(/\s*[([【{]([^)\]】}]*)[)\]】}](\s+(?:19|20)\d\d\b)?/g, (whole, inside) => (UPLOAD_WORDS.test(inside) || VIDEO_ID.test(inside.trim()) ? " " : whole))
    // "Song ft. Someone" with no brackets.
    .replace(/\s+(?:feat\.?|ft\.|featuring)\s.*$/iu, "");
  const parts = title.split(/\s+[|｜]\s+|\s+[-–—]\s+/).map((part) => squash(dropUploadTail(squash(part))));
  const kept = parts.filter((part, index) => part && (index === 0 || !onlyAboutUpload(part)));
  return squash(kept.join(" - ")) || squash(text);
}

function cleanArtist(text) {
  let artist = squash(text).replace(/\s*-\s*topic$/iu, "").replace(/\s+official$/iu, "");
  // "RickAstleyVEVO" -> "Rick Astley".
  if (/\Svevo$/iu.test(artist)) artist = artist.replace(/vevo$/iu, "").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
  return NO_ARTIST.test(artist) ? "" : squash(artist);
}

// What to look a song up by, from its details as they came: uploads and
// downloads name songs "Artist - Song (Official Video)", tag the channel as
// the artist, or have no tags at all (the file name then).
export function lookupSong({ title = "", artist = "", fileName = "" } = {}) {
  let name = cleanTitle(title || fileName);
  let who = cleanArtist(artist);
  // "Artist- Song", "Artist: Song".
  const lead = who && name.toLowerCase().startsWith(who.toLowerCase()) ? name.slice(who.length).match(/^\s*[-–—:]\s*(\S.*)$/) : null;
  if (lead) name = lead[1];
  const dash = name.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) {
    // "Artist - Song": the artist's name in front comes off; with no artist
    // tagged, it's taken as the artist.
    if (!who || sameName(dash[1], who)) {
      who = who || cleanArtist(dash[1]);
      name = dash[2];
    } else if (sameName(dash[2], who)) {
      name = dash[1];
    }
  }
  return { title: squash(name), artist: who };
}

// The search box's starting words for a song.
export function songQuery({ title = "", artist = "" } = {}) {
  return [artist, title].map((part) => String(part || "").trim()).filter(Boolean).join(" ");
}

// The lyrics LRCLIB has for a song: its exact match (title, artist and
// length within 2 s) first when there is one, then what a search by title and
// artist finds. `match` is the exact match, or the one result with the song's
// length; null when it's not clear which is the song. The album isn't asked
// for: tags name albums too many ways (the exact match misses on any
// difference), and the length already tells versions apart.
export async function findSongLyrics({ title = "", artist = "", durationSec = 0 } = {}) {
  title = String(title || "").trim();
  artist = String(artist || "").trim();
  if (!title) return { results: [], match: null };
  const seconds = Number(durationSec) > 0 ? Number(durationSec) : 0;
  const exact = artist && seconds
    ? readRecord(await request("get", { track_name: title, artist_name: artist, duration: Math.round(seconds) }))
    : null;
  let found = await request("search", artist ? { track_name: title, artist_name: artist } : { q: title });
  // The artist tag can be wrong (an uploader's channel): the title alone.
  if (artist && !exact && Array.isArray(found) && !found.length) found = await request("search", { q: title });
  const results = tidy([exact, ...(Array.isArray(found) ? found.map(readRecord) : [])], seconds, exact?.id);
  if (exact) return { results, match: results.find((record) => record.id === exact.id) || exact };
  const sameLengthResults = results.filter((record) => !record.instrumental && sameLength(record, seconds));
  return { results, match: sameLengthResults.length === 1 ? sameLengthResults[0] : null };
}

// Lyrics for anything typed: words from the title, artist or album.
export async function searchLyrics(query, durationSec = 0) {
  const q = String(query || "").trim();
  if (!q) return [];
  const found = await request("search", { q });
  return tidy(Array.isArray(found) ? found.map(readRecord) : [], Number(durationSec) || 0);
}
