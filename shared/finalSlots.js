// Difficulty-slot seeding shared by the renderer (final chart assembly) and the
// Electron main process (durable generated-take saves). Kept dependency-free so
// both ESM renderer bundles and CommonJS main-process dynamic imports can use it.

const TRACK_SECTION_BY_DIFFICULTY = Object.freeze({
  easy: "EasySingle",
  medium: "MediumSingle",
  hard: "HardSingle",
  expert: "ExpertSingle",
});

export const FINAL_SLOT_SEED_ORDER = Object.freeze(["easy", "medium", "hard", "expert"]);

function findSection(lines, sectionName) {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== `[${sectionName}]`) continue;
    let open = i + 1;
    while (open < lines.length && lines[open].trim() !== "{") open++;
    if (open >= lines.length) return null;
    let close = open + 1;
    while (close < lines.length && lines[close].trim() !== "}") close++;
    if (close >= lines.length) return null;
    return { header: i, open, bodyStart: open + 1, bodyEnd: close, close };
  }
  return null;
}

/**
 * Difficulties a chart text actually ships. YARG and Clone Hero only surface a
 * difficulty when its track contains note events, so present-but-empty
 * sections do not count.
 *
 * @param {string} chartText
 * @returns {string[]} subset of ["easy","medium","hard","expert"]
 */
export function difficultySectionsWithNotes(chartText = "") {
  const text = String(chartText || "");
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const found = [];
  for (const [difficulty, sectionName] of Object.entries(TRACK_SECTION_BY_DIFFICULTY)) {
    const section = findSection(lines, sectionName);
    if (!section) continue;
    const hasNote = lines
      .slice(section.bodyStart, section.bodyEnd)
      .some((line) => /^\s*\d+\s*=\s*N\s+(?:[0-4]|7)\s+\d+/.test(line));
    if (hasNote) found.push(difficulty);
  }
  return found;
}

/**
 * The guitar difficulties a version's chart ships: read from its text, or,
 * in a Library listing (which leaves the text out), from `guitarDifficulties`.
 *
 * @param {{text?: string, guitarDifficulties?: string[]}} chart
 * @returns {string[]}
 */
export function chartGuitarDifficulties(chart) {
  if (chart?.text) return difficultySectionsWithNotes(chart.text);
  return Array.isArray(chart?.guitarDifficulties) ? [...chart.guitarDifficulties] : [];
}

// An imported chart's guitar difficulties are takes of their own, one per
// difficulty that has notes, as its drums and bass are
// (src/pages/generate/partTakes.js). They aren't saved: the song keeps the
// imported chart as one version (id "imported"), and these come from it
// wherever guitar takes are listed. Each holds the whole chart and plays,
// edits and fills the final slot of its own difficulty.
const IMPORTED_GUITAR_PREFIX = "guitar_imported_";

export function importedGuitarTakeId(difficulty) {
  return `${IMPORTED_GUITAR_PREFIX}${difficulty}`;
}

export function isImportedGuitarTake(version) {
  return Boolean(version?.importedFrom) && String(version.id || "").startsWith(IMPORTED_GUITAR_PREFIX);
}

const isImportedChart = (version) =>
  Boolean(version) && version.id !== "final_chart" && version.source === "imported-chart" && Boolean(version.chart?.text || version.chart?.hasText) && !isImportedGuitarTake(version);

/**
 * `versions` with the imported chart's guitar takes after it (Easy first, so
 * the deck, newest first, leads with Expert). Takes already listed for a
 * chart in the list are made again; ones whose chart isn't in it stay.
 *
 * @param {object[]} versions
 * @returns {object[]}
 */
export function withImportedGuitarTakes(versions = []) {
  const list = (Array.isArray(versions) ? versions : []).filter(Boolean);
  const charts = list.filter(isImportedChart);
  if (!charts.length) return list;
  const chart = charts[0];
  const out = [];
  for (const version of list) {
    if (isImportedGuitarTake(version) && version.importedFrom === chart.id) continue;
    out.push(version);
    if (version !== chart) continue;
    const charted = chartGuitarDifficulties(chart.chart);
    charted.forEach((difficulty, index) => {
      const { noteCount, ...meta } = chart.meta || {};
      out.push({
        ...chart,
        id: importedGuitarTakeId(difficulty),
        importedFrom: chart.id,
        // Lettered as the deck shows them, the hardest first.
        badge: String.fromCharCode(65 + charted.length - 1 - index),
        settings: { ...(chart.settings || {}), difficulty },
        meta,
      });
    });
  }
  return out;
}

/**
 * Slots with an imported chart's id (older projects put the whole chart in
 * each slot) turned into the guitar take of that slot's difficulty, or empty
 * when the chart has none.
 *
 * @param {Record<string, string>} slots
 * @param {object[]} versions
 * @returns {Record<string, string>}
 */
export function importedGuitarSlots(slots = {}, versions = []) {
  // The charted difficulties of each imported chart, from the chart itself or
  // from its guitar takes when only those are in the list.
  const charted = new Map();
  for (const version of Array.isArray(versions) ? versions : []) {
    if (isImportedGuitarTake(version)) {
      if (!charted.has(version.importedFrom)) charted.set(version.importedFrom, []);
      charted.get(version.importedFrom).push(version.settings?.difficulty);
    } else if (isImportedChart(version)) charted.set(version.id, chartGuitarDifficulties(version.chart));
  }
  const next = { ...(slots || {}) };
  for (const [difficulty, id] of Object.entries(next)) {
    if (!charted.has(id)) continue;
    next[difficulty] = charted.get(id).includes(difficulty) ? importedGuitarTakeId(difficulty) : "";
  }
  return next;
}

/**
 * Final-chart slot map an imported chart can seed on its own: every difficulty
 * section it ships that has notes maps to that difficulty's imported guitar
 * take. Callers merge this under their existing assignments (generated takes
 * keep precedence for their own difficulty).
 *
 * @param {Array<{id: string, source?: string, chart?: {text?: string}}>} versions
 * @param {string[]} [order]
 * @returns {Record<string, string>} slots ("" where unfilled)
 */
export function importedFinalSlotSeed(versions = [], order = FINAL_SLOT_SEED_ORDER) {
  const slots = order.reduce((map, difficulty) => ({ ...map, [difficulty]: "" }), {});
  for (const version of withImportedGuitarTakes(versions)) {
    if (!isImportedGuitarTake(version)) continue;
    const difficulty = version.settings?.difficulty;
    if (difficulty in slots && !slots[difficulty]) slots[difficulty] = version.id;
  }
  return slots;
}

// A version the Guitar deck lists, and that a guitar slot can hold. An
// imported chart is listed as its guitar takes (withImportedGuitarTakes), one
// per difficulty that has notes; the chart itself is not a take, and one that
// holds only drums, bass or vocals has none. Library listings keep a
// generated take's chart as `hasText` instead of the text, and that is still
// a guitar take. The final chart is not a take.
export function isGuitarTake(version) {
  if (!version || version.id === "final_chart") return false;
  if (version.source !== "imported-chart") return Boolean(version.chart?.text || version.chart?.hasText);
  return isImportedGuitarTake(version) && chartGuitarDifficulties(version.chart).includes(version.settings?.difficulty);
}
