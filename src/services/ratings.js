// How hard each take is to play (src/lib/difficulty). Takes are rated from
// their notes when they're first shown, in a worker, and again when an edit
// changes them. Nothing is saved with the song: a rating takes milliseconds.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isFiveLaneDrumChart } from "../../shared/fiveLaneDrums.js";
import { difficultySectionsWithNotes } from "../../shared/finalSlots.js";
import { exportedVocalsTake, importedSource, withPartTracks } from "../../shared/partTracks.js";
import { versionLeadInMs } from "../../shared/projectFile.js";
import { hasPitchedVocals } from "../../shared/vocalsExport.js";
import { gameTier } from "../data/chartDifficulty.js";
import { readChartVocals, VOCALS_FORMAT } from "../lib/chart/vocals.js";
import { getVersionDifficulty } from "./finalChart.js";
import { selectVersion } from "./rbExportCheck.js";
import { getSongRecord } from "./songLibrary.js";

// ---------- what the model reads ----------

const FIVE_LANE_INI = "[song]\nfive_lane_drums = True\n";

function chartInput(part, difficulty, text, fiveLane = null) {
  if (!text) return null;
  const five = part === "drums" && isFiveLaneDrumChart(text, { fiveLaneDrums: fiveLane === true ? true : null });
  return { part, difficulty, text, iniText: five ? FIVE_LANE_INI : null };
}

// Lyrics alone have nothing to sing, and no part in the games.
function vocalsInput(vocals) {
  return vocals?.format === VOCALS_FORMAT && hasPitchedVocals(vocals) ? { part: "vocals", vocals } : null;
}

// A take in an open song, as the deck lists it.
function takeInput({ track, vocals }) {
  if (track.instrument === "vocals") return vocalsInput(vocals);
  return chartInput(track.part || "guitar", track.difficulty, track.chartText, track.fiveLaneDrums);
}

const IMPORTED_ID = /^(guitar|drums|bass)_imported_(easy|medium|hard|expert)$/;

// The same take in a saved song.
export function savedTakeInput(record, id) {
  const imported = importedSource(record)?.text || "";
  const own = IMPORTED_ID.exec(id);
  if (own) {
    return chartInput(own[1], own[2], imported, record.meta?.fiveLaneDrums);
  }
  if (id === "vocals_imported") {
    const saved = record.parts?.vocals?.imported;
    return vocalsInput(saved?.format === VOCALS_FORMAT ? saved : readChartVocals(imported));
  }
  const version = record.versions?.find((item) => item?.id === id);
  if (version) return chartInput("guitar", getVersionDifficulty(version), version.chart?.text);
  for (const [part, { takes } = {}] of Object.entries(record.parts || {})) {
    const take = Array.isArray(takes) && takes.find((item) => item?.id === id);
    if (!take) continue;
    if (part === "vocals") return vocalsInput(take.vocals);
    return chartInput(part, getVersionDifficulty(take), take.chart?.text, take.meta?.fiveLaneDrums);
  }
  return null;
}

// Two takes with the same notes share a rating (cyrb53).
function hash(text) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${(b >>> 0).toString(36)}${(a >>> 0).toString(36)}`;
}

function inputKey(input) {
  const { part, difficulty = "", text, iniText } = input;
  return `${part}|${difficulty}|${iniText ? 5 : ""}|${hash(text ?? JSON.stringify(input))}`;
}

// ---------- the ratings ----------

const ratings = new Map(); // key -> rating, null when there's too little to rate
const waiting = new Map(); // key -> input
const listeners = new Set();
let changes = 0;
let announcing = 0;
let worker = null;
let ratingHere = false;
let workerWorks = typeof Worker === "function";

function settle(key, rating) {
  waiting.delete(key);
  ratings.set(key, rating);
  // A song's takes are rated together; the page updates once for a bunch.
  announcing ||= setTimeout(() => {
    announcing = 0;
    changes += 1;
    listeners.forEach((listener) => listener());
  }, 30);
}

// Where workers can't start, takes are rated between the page's own work.
async function rateHere() {
  if (ratingHere) return;
  ratingHere = true;
  const { rate } = await import("../lib/difficulty/index.js").catch(() => ({ rate: () => null }));
  for (const [key, input] of waiting) {
    let rating = null;
    try {
      rating = rate(input);
    } catch (error) {
      console.warn("Couldn't rate a take", error);
    }
    settle(key, rating);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  ratingHere = false;
}

function giveUpOnWorker() {
  worker?.terminate();
  worker = null;
  workerWorks = false;
  rateHere();
}

function startWorker() {
  try {
    worker = new Worker(new URL("../lib/difficulty/worker.js", import.meta.url), { type: "module" });
  } catch {
    workerWorks = false;
    return;
  }
  worker.onmessage = ({ data }) => settle(data.key, data.rating);
  worker.onerror = giveUpOnWorker;
  worker.onmessageerror = giveUpOnWorker;
}

function request(key, input) {
  if (ratings.has(key) || waiting.has(key)) return;
  waiting.set(key, input);
  if (workerWorks && !worker) startWorker();
  if (worker) worker.postMessage({ key, input });
  else rateHere();
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function rated(input) {
  const key = inputKey(input);
  request(key, input);
  return new Promise((resolve) => {
    const check = () => {
      if (!ratings.has(key)) return;
      stop();
      resolve(ratings.get(key));
    };
    const stop = subscribe(check);
    check();
  });
}

/**
 * The games' difficulty number for each part of a song's export: its hardest
 * difficulty's rating (shared/songIni.js exportedTiers picks where it's used).
 *
 * @param {string} songId
 * @param {string | null} versionId the exported guitar take
 * @returns {Promise<Record<string, number>>} { guitar: 3, ... }
 */
export async function exportTiers(songId, versionId = null) {
  try {
    const record = await getSongRecord(songId);
    // A song that can't be rated still goes out.
    const tooLong = new Promise((resolve) => setTimeout(resolve, 10000, {}));
    return await Promise.race([tiersOf(record, versionId), tooLong]);
  } catch (error) {
    console.warn("Couldn't rate the export", error);
    return {};
  }
}

async function tiersOf(record, versionId) {
  const { version, chartText } = selectVersion(record, versionId);
  if (!chartText) return {};
  const merged = withPartTracks(chartText, record, versionLeadInMs(version));
  const hardest = { guitar: difficultySectionsWithNotes(chartText).at(-1) };
  for (const part of ["bass", "drums"]) hardest[part] = merged.parts[part].difficulties.at(-1);
  const inputs = Object.entries(hardest).filter(([, difficulty]) => difficulty)
    .map(([part, difficulty]) => chartInput(part, difficulty, merged.chartText, merged.parts.drums.fiveLane));
  const slotted = exportedVocalsTake(record);
  const sung = slotted && vocalsInput(slotted.take ? slotted.take.vocals : record.parts.vocals.imported);
  if (sung) inputs.push(sung);
  const list = await Promise.all(inputs.map(rated));
  return Object.fromEntries(list.filter(Boolean).map((rating) => [rating.part, gameTier(rating)]));
}

const useChanges = () => useSyncExternalStore(subscribe, () => changes);

// ---------- hooks ----------

const takeKeys = new WeakMap(); // a take's track -> { key, input }

function keyed(take) {
  if (!take?.track) return null;
  let entry = takeKeys.get(take.track);
  if (!entry) {
    const input = takeInput(take);
    entry = input ? { key: inputKey(input), input } : { key: "", input: null };
    takeKeys.set(take.track, entry);
  }
  return entry.input ? entry : null;
}

/**
 * The ratings of an open song's takes, rating the ones that have none yet. An
 * edited take keeps its old one until the new one is in.
 *
 * @param {object[]} takes
 * @param {string} songId
 * @returns {(take: object) => object | null}
 */
export function useRatings(takes, songId) {
  useChanges();
  const known = useRef({ songId, byId: new Map() });
  if (known.current.songId !== songId) known.current = { songId, byId: new Map() };
  useEffect(() => {
    for (const take of takes) {
      const entry = keyed(take);
      if (entry) request(entry.key, entry.input);
    }
  });
  return (take) => {
    const { byId } = known.current;
    const entry = keyed(take);
    if (!entry) return null;
    if (ratings.has(entry.key)) byId.set(take.id, ratings.get(entry.key));
    return byId.get(take.id) || null;
  };
}

const savedKeys = new Map(); // song and when it was last changed -> take id -> key

/**
 * The ratings of the takes in a listed song's final chart. A listing leaves
 * the charts out, so the song is read in full the first time.
 *
 * @param {object} record a Library listing's record
 * @param {string[]} ids the takes
 * @returns {(take: object) => object | null}
 */
export function useSavedRatings(record, ids) {
  useChanges();
  const [, setRead] = useState(0);
  const list = ids.join("\n");
  const song = record?.id ? `${record.id}|${record.updatedAt || ""}|${list}` : "";
  useEffect(() => {
    if (!song || !list || savedKeys.has(song)) return undefined;
    let gone = false;
    getSongRecord(record.id).then((full) => {
      if (gone || !full) return;
      const keys = new Map();
      for (const id of list.split("\n")) {
        const input = savedTakeInput(full, id);
        if (!input) continue;
        const key = inputKey(input);
        keys.set(id, key);
        request(key, input);
      }
      savedKeys.set(song, keys);
      setRead((count) => count + 1);
    }).catch(() => {}); // the rings stay empty
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song]);
  return useCallback((take) => ratings.get(savedKeys.get(song)?.get(take?.id)) || null, [song]);
}
