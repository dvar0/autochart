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
