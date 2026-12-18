// Pure helpers for the Rock Band 3 missing-difficulties sheet and queue:
// which missing parts can be generated, merging per-song difficulty
// overrides, and resetting finished runs so a requested pair can queue again.
// Kept dependency-free.

export const RB_MISSING_DIFFICULTIES = Object.freeze(["easy", "medium", "hard", "expert"]);
export const RB_MISSING_PART_ORDER = Object.freeze(["guitar", "bass", "drums", "keys"]);
// No generator writes keys; a chart only has them when it was imported with all four.
export const RB_MISSING_UNAVAILABLE_PARTS = Object.freeze(["keys"]);

export function rbMissingRows(missing = {}) {
  const source = missing && typeof missing === "object" ? missing : {};
  return RB_MISSING_PART_ORDER
    .map((part) => ({
      part,
      difficulties: RB_MISSING_DIFFICULTIES.filter((difficulty) =>
        Array.isArray(source[part]) && source[part].includes(difficulty)
      ),
      generatable: !RB_MISSING_UNAVAILABLE_PARTS.includes(part),
    }))
    .filter((row) => row.difficulties.length);
}

// Adds the requested difficulties to a queue item's overrides without
// dropping overrides other parts already carry.
export function mergeMissingOverrides(existing, overrides) {
  const out = {};
  for (const [part, value] of Object.entries(existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {})) {
    const difficulties = Array.isArray(value?.difficulties)
      ? RB_MISSING_DIFFICULTIES.filter((difficulty) => value.difficulties.includes(difficulty))
      : [];
    if (difficulties.length) out[part] = { difficulties };
  }
  for (const [part, value] of Object.entries(overrides && typeof overrides === "object" ? overrides : {})) {
    const added = Array.isArray(value?.difficulties)
      ? RB_MISSING_DIFFICULTIES.filter((difficulty) => value.difficulties.includes(difficulty))
      : [];
    if (!added.length) continue;
    const previous = out[part]?.difficulties || [];
    out[part] = { difficulties: RB_MISSING_DIFFICULTIES.filter((difficulty) => previous.includes(difficulty) || added.includes(difficulty)) };
  }
  return out;
}

// Resets non-running runs for exactly the requested (part, difficulty) pairs.
// Running runs and other pairs are left untouched.
export function resetRequestedRuns(runs, overrides, createRun) {
  const requested = new Set();
  for (const [part, value] of Object.entries(overrides && typeof overrides === "object" ? overrides : {})) {
    for (const difficulty of Array.isArray(value?.difficulties) ? value.difficulties : []) {
      requested.add(`${part}|${difficulty}`);
    }
  }
  if (!requested.size || !Array.isArray(runs)) return 0;
  let reset = 0;
  for (const run of runs) {
    if (!run || run.status === "running") continue;
    if (!requested.has(`${run.part}|${run.difficulty}`)) continue;
    Object.assign(run, createRun(run.part, run.difficulty));
    reset += 1;
  }
  return reset;
}

/**
 * Groups missing entries for the multi-song sheet:
 * [{ songId, title, artist, missing, parts }] -> { groups, songCount,
 * queueableCount, unqueueableCount }.
 */
export function rbMissingSongGroups(entries = []) {
  const groups = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    const rows = rbMissingRows(entry.missing).map((row) => ({
      ...row,
      label: row.part,
    }));
    if (!rows.length) continue;
    groups.push({
      songId: String(entry.songId || ""),
      title: String(entry.title || entry.name || ""),
      artist: String(entry.artist || ""),
      rows,
      parts: entry.parts || null,
      queueable: rows.some((row) => row.generatable),
      hasUnavailable: rows.some((row) => !row.generatable),
    });
  }
  return {
    groups,
    songCount: groups.length,
    queueableCount: groups.filter((group) => group.queueable).length,
    unqueueableCount: groups.filter((group) => !group.queueable).length,
  };
}

/**
 * What copying missing difficulties would do for one song or a batch of
 * entries: returns [{ part, source, comparison, targets }] groups. The source
 * is the nearest filled difficulty, preferring the next harder one, else the
 * next easier one. comparison is "harder" when the copy comes from a harder
 * difficulty (so the target plays just as hard), else "easier".
 */
export function rbFillPlan(missing = {}, parts = null) {
  const groups = [];
  const source = missing && typeof missing === "object" ? missing : {};
  for (const part of RB_MISSING_PART_ORDER) {
    const requested = RB_MISSING_DIFFICULTIES.filter((difficulty) =>
      Array.isArray(source[part]) && source[part].includes(difficulty));
    if (!requested.length) continue;
    const filled = parts?.[part]?.filled;
    const known = filled && typeof filled === "object";
    // Requested difficulties are the missing ones, so they can never be a
    // copy source; without parts metadata the other difficulties can.
    const available = RB_MISSING_DIFFICULTIES.filter((difficulty) =>
      !requested.includes(difficulty) && (!known || Boolean(filled[difficulty])));
    if (!available.length) continue;
    const buckets = new Map();
    for (const difficulty of requested) {
      const index = RB_MISSING_DIFFICULTIES.indexOf(difficulty);
      const from = RB_MISSING_DIFFICULTIES.slice(index + 1).find((item) => available.includes(item))
        || RB_MISSING_DIFFICULTIES.slice(0, index).reverse().find((item) => available.includes(item));
      if (!from) continue;
      const comparison = RB_MISSING_DIFFICULTIES.indexOf(from) > index ? "harder" : "easier";
      const key = `${part}|${from}|${comparison}`;
      if (!buckets.has(key)) buckets.set(key, { part, source: from, comparison, targets: [] });
      buckets.get(key).targets.push(difficulty);
    }
    groups.push(...buckets.values());
  }
  return groups;
}

/**
 * Pure planning step for queueMissingDifficultiesBatch: normalizes requested
 * difficulties per song against the parts that can be generated. Keys-only
 * requests are skipped (no generator writes keys). `supportedByPart(part)`
 * returns { available, difficulties } or false when no model is ready.
 */
export function rbMissingQueuePlan(entries = [], { queueParts = ["guitar", "drums", "bass", "vocals"], supportedByPart = () => ({ available: true, difficulties: RB_MISSING_DIFFICULTIES }) } = {}) {
  const plans = [];
  const skipped = [];
  const unavailable = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    const overrides = {};
    for (const part of queueParts) {
      if (part === "vocals") continue;
      const requested = Array.isArray(entry.missing?.[part])
        ? RB_MISSING_DIFFICULTIES.filter((difficulty) => entry.missing[part].includes(difficulty))
        : [];
      if (!requested.length) continue;
      const info = supportedByPart(part, entry);
      if (info && info.available === false) {
        unavailable.push(part);
        continue;
      }
      const supported = Array.isArray(info?.difficulties) ? info.difficulties : RB_MISSING_DIFFICULTIES;
      const difficulties = requested.filter((difficulty) => supported.includes(difficulty));
      if (!difficulties.length) unavailable.push(part);
      else overrides[part] = { difficulties };
    }
    if (Object.keys(overrides).length) plans.push({ entry, overrides });
    else skipped.push(entry);
  }
  return { plans, skipped, unavailable };
}
