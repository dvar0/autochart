// Pure helpers for the usage counts: field values with a few fixed answers
// each, and what an export says about its takes. Shared by the browser
// version (src/web/usageCounts.js), the renderer (src/services/usageCounts.js)
// and the desktop app's main process (electron/usageCounts.cjs). No DOM, no
// Node APIs. The event and field list is shared/usageEvents.js.
import { chartProvenance } from "./chartProvenance.js";
import { FINAL_SLOT_SEED_ORDER, importedFinalSlotSeed, importedGuitarSlots, isGuitarTake, withImportedGuitarTakes } from "./finalSlots.js";
import { EXPORTED_PARTS, exportedVocalsTake, partSlotIds, takeOrigin } from "./partTracks.js";

// "fretformer.v2-onnx" from "autochart.fretformer.v2-onnx".
export function modelName(generatorId = "") {
  return String(generatorId).replace(/^autochart\./, "").toLowerCase() || "unknown";
}

// Rounded ranges, never exact times: "2-5" minutes, "20+".
export function minutesRange(seconds) {
  const minutes = Number(seconds) / 60;
  if (!Number.isFinite(minutes) || minutes < 0) return "unknown";
  const edges = [1, 2, 5, 10, 20];
  const upper = edges.findIndex((edge) => minutes < edge);
  if (upper < 0) return "20+";
  return `${upper ? edges[upper - 1] : 0}-${edges[upper]}`;
}

export function songLengthRange(seconds) {
  const minutes = Number(seconds) / 60;
  if (!Number.isFinite(minutes) || minutes <= 0) return "unknown";
  const edges = [1, 3, 5, 8];
  const upper = edges.findIndex((edge) => minutes < edge);
  if (upper < 0) return "8+";
  return `${upper ? edges[upper - 1] : 0}-${edges[upper]}`;
}

// How many edit operations an edit session applied, as a range. Null sends
// nothing: a session that changed nothing isn't counted.
export function changesRange(changes) {
  const count = Number(changes);
  if (!Number.isFinite(count) || count < 1) return null;
  if (count > 50) return "50+";
  return count <= 10 ? "1-10" : "11-50";
}

// What went wrong, as one of a few fixed codes. The error's own message never
// leaves the page or the app: it can name the song's file.
export function failureReason(error) {
  const code = String(error?.code || "");
  const text = `${error?.name || ""} ${error?.message || error || ""}`;
  if (code === "storage_full" || /quota/i.test(text)) return "storage_full";
  if (code === "decode_failed") return "decode_failed";
  if (/out of memory|allocation failed|bad_alloc|RangeError|OOM/i.test(text)) return "out_of_memory";
  if (/device (was )?lost|lost the device|GPUDevice|context lost/i.test(text)) return "gpu_lost";
  if (/no usable WebGPU|WebGPU is not|webgpu.*(unavailable|not supported)/i.test(text)) return "no_webgpu";
  if (/can't decode|unable to decode|decodeAudioData/i.test(text)) return "decode_failed";
  if (/fetch|network|download|HTTP \d{3}|sha256|checksum/i.test(text)) return "download_failed";
  if (/engine stopped unexpectedly/i.test(text)) return "engine_crashed";
  // The engine child died mid-run ("Engine exited with code N", "Engine was
  // stopped by SIG.."): a crash, not whatever it was doing.
  if (/engine (exited with code|was stopped by)/i.test(text)) return "engine_crashed";
  return "other";
}

export function stageName(stage) {
  const value = String(stage || "").toLowerCase();
  return /^[a-z][a-z0-9_-]{0,23}$/.test(value) ? value : "unknown";
}

// The part a run, take or count is about: one of the four, guitar by default
// (guitar runs carry no part in the payload).
export function partName(part) {
  const value = String(part || "").toLowerCase();
  return ["guitar", "bass", "drums", "vocals"].includes(value) ? value : "guitar";
}

// The difficulty a count is about: the four, or "all" when one take serves
// every difficulty (vocals). Expert by default, as the runs are.
export function difficultyName(difficulty) {
  const value = String(difficulty || "").toLowerCase();
  if (value === "all") return "all";
  return ["easy", "medium", "hard", "expert"].includes(value) ? value : "expert";
}

// The language lyrics are in: the four the models listen for, "other" for a
// language stored that isn't one of them, "unknown" when none was given.
export function languageCode(language) {
  const value = String(language || "").toLowerCase();
  if (!value) return "unknown";
  return ["en", "es", "pt", "ja"].includes(value) ? value : "other";
}

// Where a take being exported came from, for guitar takes: an imported chart
// (or an edit of one), an Inpaint result kept in it, hand edits on a
// generated take, or the model's own take. The model is the take's lineage
// generator: the base take's for edits and Inpaint results, never "edited".
export function guitarTakeCounts(version, versions = []) {
  const provenance = chartProvenance(version, versions);
  if (!provenance.generators.length && !provenance.generatedDifficulties.length) {
    return { source: "imported", model: "none" };
  }
  const model = modelName(provenance.generators[0]);
  // Kept Inpaint areas are recorded in the edit history (redos kept in the
  // take), with or without hand edits on top.
  if (version?.editHistory?.redos?.some((redo) => redo.active >= 0) || version?.meta?.inpainted) {
    return { source: "inpainted", model };
  }
  // Edited imported takes keep source: "generated" + meta.edited, so the
  // provenance above, not the source field, decides "imported".
  if (version?.meta?.edited) return { source: "edited", model };
  return { source: "generated", model };
}

// The same for a part's take (drums, bass, vocals), by its own lineage.
export function partTakeCounts(take, takes = []) {
  if (!take) return { source: "imported", model: "none" };
  const id = String(take.id || "");
  if (take.vocals?.source === "lyrics") return { source: "lyrics", model: "none" };
  if (take.source === "imported-chart" || id === "vocals_imported" || id.includes("_imported_")) {
    return { source: "imported", model: "none" };
  }
  const origin = takeOrigin(take, takes);
  if (!origin.generated) return { source: "imported", model: "none" };
  // Kept Inpaint areas are recorded in the edit history (redos kept in the
  // take), with or without hand edits on top.
  if (take.editHistory?.redos?.some((redo) => redo.active >= 0) || take.meta?.inpainted) {
    return { source: "inpainted", model: modelName(origin.generator) };
  }
  return { source: take.meta?.edited ? "edited" : "generated", model: modelName(origin.generator) };
}

// The guitar final slots as the export ships them: saved ones, else each
// difficulty the imported chart has. Takes are the versions with the
// imported chart's guitar takes added, as the deck lists them.
function guitarFinalSlots(record) {
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const arrangement = (Array.isArray(record?.arrangements) ? record.arrangements : [])
    .find((item) => item?.id === "arr_final");
  const saved = arrangement?.slots && typeof arrangement.slots === "object" ? arrangement.slots : {};
  const slots = { ...importedFinalSlotSeed(versions), ...saved };
  return { slots: importedGuitarSlots(slots, versions), takes: withImportedGuitarTakes(versions) };
}

// What an export counted as: one `exported` ({ format, parts }) and one
// `take_exported` per filled slot, decided from the same slot resolution the
// export writes (shared/partTracks.js, shared/finalSlots.js).
export function exportCounts(record, { format = "" } = {}) {
  const takes = [];
  const parts = new Set();
  const difficulties = [...FINAL_SLOT_SEED_ORDER].reverse();

  const { slots, takes: guitarTakes } = guitarFinalSlots(record);
  for (const difficulty of difficulties) {
    const id = slots[difficulty];
    if (!id) continue;
    const version = guitarTakes.find((item) => item.id === id);
    if (!version || !isGuitarTake(version)) continue;
    takes.push({ part: "guitar", difficulty, ...guitarTakeCounts(version, guitarTakes) });
    parts.add("guitar");
  }

  for (const part of EXPORTED_PARTS) {
    const slotIds = partSlotIds(record, part);
    const saved = record?.parts?.[part];
    const partTakes = Array.isArray(saved?.takes) ? saved.takes : [];
    for (const difficulty of difficulties) {
      const id = slotIds[difficulty];
      if (!id) continue;
      // A slot the export skips (its take's chart is gone) isn't counted.
      const take = partTakes.find((item) => item.id === id) || null;
      if (!take && !id.startsWith(`${part}_imported_`)) continue;
      if (take && !take.chart?.text) continue;
      takes.push({ part, difficulty, ...partTakeCounts(take, partTakes) });
      parts.add(part);
    }
  }

  // Vocals aren't a .chart track: the export writes one take for every
  // difficulty it fills, so it counts once, difficulty "all".
  const slotted = exportedVocalsTake(record);
  if (slotted) {
    const vocalsTakes = Array.isArray(record?.parts?.vocals?.takes) ? record.parts.vocals.takes : [];
    let counts;
    if (!slotted.take) counts = { source: "imported", model: "none" };
    else counts = partTakeCounts(slotted.take, vocalsTakes);
    takes.push({ part: "vocals", difficulty: "all", ...counts });
    parts.add("vocals");
  }

  return {
    exported: { format: String(format || ""), parts: [...parts].sort().join("+") },
    takes,
  };
}
