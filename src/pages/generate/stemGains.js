// The per-(band, frame) gain a live stem stream needs, computed from a
// separation's stored mel tables in one streaming pass (melTables.mjs
// scanMelTableRows), so a long song's tables are never held whole. The gain
// is the same soft mask createStemStream derives from full powers: per cell,
// sqrt(sum of the heard stems' power / mix power), clipped to 1, with the
// tables' folds taken out of the containing channel exactly as
// shared/stemTables.js stemPowers does. Stored as Uint16 (gain * 65535), so a
// 2+ hour song's gains are ~60 MB instead of ~1 GB of float powers.
import { melTablesHeader, melPowerSteps, scanMelTableRows } from "../../../engine/lib/onnx/melTables.mjs";
import { tableFolds } from "../../../shared/stemTables.js";

// The summed power per (band, frame) of the stems `heardIds` heard together
// ("mix" alone: every stem), from one streaming pass over the tables, with
// the tables' folds taken out of the containing channel exactly as
// shared/stemTables.js stemPowers does. withMix: also the mix's power.
// shouldAbort(): stop early (a newer pick). Resolves with
// { nMels, nFrames, heard: Float32Array, mix: Float32Array | null }.
export async function scanStemPower(compressed, rowIds, heardIds, { withMix = false, shouldAbort = null } = {}) {
  const header = await melTablesHeader(compressed);
  const shapes = header.shapes || [];
  if (!header.channels?.length || !shapes.length) throw new Error("This separation has no stem tables.");
  const [nMels, nFrames] = shapes[0];
  for (const shape of shapes) {
    if (shape[0] !== nMels || shape[1] !== nFrames) throw new Error("Uneven stem table shapes.");
  }
  const channels = new Set(header.channels);
  const folded = tableFolds({ recipe: header.recipe });
  const inside = new Set(Object.values(folded).flat());
  const parts = rowIds.filter((id) => !inside.has(id) && channels.has(id));
  // The mix is every stored part as is: a folded channel already holds its
  // folded stems, so nothing is taken out of it.
  const wholeMix = heardIds.includes("mix");
  const heard = wholeMix ? parts : heardIds.filter((id) => channels.has(id));
  if (!heard.length) throw new Error("This separation has none of those stems.");
  const nCells = nMels * nFrames;
  const mix = withMix ? new Float32Array(nCells) : null;
  const heardPower = new Float32Array(nCells);
  // A heard stem folded into another channel needs its own stored power kept
  // to apply stemPowers' clamp (max(own - within, own * 1e-4)).
  const foldOwn = new Map();
  const foldWithin = new Map();
  for (const id of wholeMix ? [] : heard) {
    if ((folded[id] || []).length) {
      foldOwn.set(id, new Float32Array(nCells));
      foldWithin.set(id, new Float32Array(nCells));
    }
  }
  const { lut, floor, step } = melPowerSteps(header.peak);
  const powerAt = (db) => {
    const q = Math.round((db - floor) / step);
    return lut[q < 0 ? 0 : q > lut.length - 1 ? lut.length - 1 : q];
  };
  await scanMelTableRows(compressed, (name, band, row, frames) => {
    if (shouldAbort?.()) throw new Error("Superseded.");
    const base = band * frames;
    const isPart = mix && parts.includes(name);
    const isHeard = heard.includes(name);
    const ownIds = [...foldOwn.keys()].filter((id) => id === name);
    const withinIds = [...foldWithin.keys()].filter((id) => (folded[id] || []).includes(name));
    if (!isPart && !isHeard && !ownIds.length && !withinIds.length) return;
    for (let t = 0; t < frames; t += 1) {
      const power = powerAt(row[t]);
      const cell = base + t;
      if (isPart) mix[cell] += power;
      if (isHeard) heardPower[cell] += power;
      for (const id of ownIds) foldOwn.get(id)[cell] += power;
      for (const id of withinIds) foldWithin.get(id)[cell] += power;
    }
  });
  for (const [id, own] of foldOwn) {
    const within = foldWithin.get(id);
    for (let i = 0; i < nCells; i += 1) {
      heardPower[i] += Math.max(own[i] - within[i], own[i] * 1e-4) - own[i];
    }
  }
  return { nMels, nFrames, heard: heardPower, mix };
}

// compressed: the tables file's bytes; rowIds: the stem set's row ids;
// heardIds: the stems heard together. shouldAbort(): stop early (a newer pick).
// Resolves with { nMels, nFrames, gains: Uint16Array }.
export async function computeStemGains(compressed, rowIds, heardIds, shouldAbort = null) {
  const { nMels, nFrames, heard, mix } = await scanStemPower(compressed, rowIds, heardIds, { withMix: true, shouldAbort });
  const nCells = nMels * nFrames;
  const gains = new Uint16Array(nCells);
  for (let i = 0; i < nCells; i += 1) {
    let g = Math.sqrt((heard[i] + 1e-20) / (mix[i] + 1e-20));
    if (g > 1) g = 1;
    gains[i] = Math.round(g * 65535);
  }
  return { nMels, nFrames, gains };
}
