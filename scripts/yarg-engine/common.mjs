// Shared by the case generator and the probe: imports from the JS port and a cached chart loader.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const YARG = path.join(HERE, "..", "..", "src", "lib", "play", "yarg");
export const imp = (rel) => import(pathToFileURL(path.join(YARG, rel)).href);

export const { loadSongChart } = await imp("chart/loadSongChart.js");
export const { Instrument, Difficulty } = await imp("instrumentEnums.js");
export const { EnginePreset } = await imp("game/presets/enginePreset.js");
export const { InstrumentDifficulty } = await imp("chart/tracks/instrumentDifficulty.js");
export const { GameInput } = await imp("input/gameInput.js");
export const { YargFiveFretGuitarEngine } = await imp("engine/guitar/engines/yargFiveFretGuitarEngine.js");
export const { YargDrumsEngine } = await imp("engine/drums/engines/yargDrumsEngine.js");
export const { DrumMode } = await imp("engine/drums/drumsEngineParameters.js");
export const { setDrumActivationFlags } = await imp("chart/tracks/instrumentDifficultyExtensions.js");
export const { PhraseType } = await imp("chart/events/phrase.js");
export const { GuitarAction } = await imp("input/inputActions.js");

const chartCache = new Map();

// The loaded SongChart of a song folder (notes.chart + optional song.ini), cached.
export function loadChartCached(songDir) {
  if (chartCache.has(songDir)) return chartCache.get(songDir);
  const chartBytes = new Uint8Array(fs.readFileSync(path.join(songDir, "notes.chart")));
  const iniFile = path.join(songDir, "song.ini");
  const iniBytes = fs.existsSync(iniFile) ? new Uint8Array(fs.readFileSync(iniFile)) : null;
  const { songChart } = loadSongChart({ chartBytes, iniText: iniBytes });
  if (chartCache.size > 8) chartCache.delete(chartCache.keys().next().value);
  chartCache.set(songDir, songChart);
  return songChart;
}

export const GUITAR_STARS = [0.06, 0.12, 0.2, 0.47, 0.78, 1.15];
export const BASS_STARS = [0.05, 0.1, 0.19, 0.47, 0.78, 1.15];
export const DRUM_STARS = [0.06, 0.12, 0.2, 0.45, 0.75, 1.09];
export const SOLO_STARS = [0.05, 0.1, 0.2, 0.35, 0.65, 0.95];
export const SP_ACTIVATION = { Freestyle: 0, RightmostLane: 1, RightmostNote: 2, AllNotes: 3 };
