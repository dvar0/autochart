// Five-lane Guitar Hero drums to Rock Band 3 four-lane Pro Drums conversion.
// Pure JavaScript, no Node APIs and no dependencies. Shared by the preview
// chart parser, the drums editor, Clone Hero / YARG export and RB3 MIDI.
//
// A five-lane .chart has no cymbal flags: N 1 red, 2 yellow cymbal, 3 blue
// tom, 4 orange cymbal, 5 green floor tom, with dynamics N 34..38 accents
// and N 40..44 ghosts for lanes 1..5. A four-lane Pro chart uses N 1..4 and
// cymbal flags N 66..68 (yellow, blue, green).
//
// Collision rules are resolved per tick across every difficulty so a tom
// marker in one difficulty can never contradict a cymbal in another:
//   N 4 + N 5 (no N 3):           N 4 -> Blue Cymbal,    N 5 -> Green Tom
//   N 3 + N 4 + N 5 (no N 2):     N 3 -> Yellow Tom,     N 4 -> Blue Cymbal, N 5 -> Green Tom
//   N 2 + N 3 + N 4 + N 5:        N 2 -> Yellow Cymbal,  N 3 -> Blue Tom,    N 5 -> Green Tom (N 4 folds into N 5)
//   N 5 alone (or with N 2/N 3):  N 5 -> Green Tom

const DRUM_SECTIONS = new Set(["EasyDrums", "MediumDrums", "HardDrums", "ExpertDrums"]);
const HEADER = /^\s*\[(.+)\]\s*$/;
const N_LINE = /^(\s*)(\d+)(\s*=\s*N\s+)(\d+)(\s+)(\S+)(\s*)$/;

function sectionNameOf(line, current) {
  const match = line.match(HEADER);
  if (match) return match[1].trim();
  return current;
}

/**
 * Whether a .chart's drums are five-lane. Four-lane cymbal flags always mean
 * four-lane Pro; otherwise an explicit true means five-lane, false means
 * four-lane, and any N 5 means five-lane.
 */
export function isFiveLaneDrumChart(chartText, { fiveLaneDrums = null } = {}) {
  if (fiveLaneDrums === false) return false;
  const lines = String(chartText || "").split(/\r?\n/);
  let section = "";
  let sawFive = false;
  for (const line of lines) {
    section = sectionNameOf(line, section);
    if (!DRUM_SECTIONS.has(section)) continue;
    const match = line.match(N_LINE);
    if (!match) continue;
    const value = Number(match[4]);
    if (value >= 66 && value <= 68) return false;
    if (value === 5) sawFive = true;
  }
  if (fiveLaneDrums === true) return true;
  return sawFive;
}

function hasN5InSection(bodyLines) {
  for (const line of bodyLines) {
    const match = line.match(N_LINE);
    if (match && Number(match[4]) === 5) return true;
  }
  return false;
}

function hasFlagsInSection(bodyLines) {
  for (const line of bodyLines) {
    const match = line.match(N_LINE);
    if (!match) continue;
    const value = Number(match[4]);
    if (value >= 66 && value <= 68) return true;
  }
  return false;
}

function sectionBodies(lines) {
  const sections = new Map();
  let section = "";
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const name = sectionNameOf(lines[i], null);
    if (name !== null) {
      if (section && start >= 0) sections.set(section, { start, end: i });
      section = DRUM_SECTIONS.has(name) ? name : "";
      start = i + 1;
      continue;
    }
    if (section && lines[i].trim() === "}" && start >= 0) {
      sections.set(section, { start, end: i });
      section = "";
      start = -1;
    }
  }
  if (section && start >= 0) sections.set(section, { start, end: lines.length });
  return sections;
}

/**
 * Converts five-lane drum sections in a .chart to four-lane Pro. Already
 * four-lane sections keep their own tom/cymbal choices; every section's
 * collision at a shared tick is resolved from the tick's combined lanes.
 * Returns the chart text.
 */
export function convertFiveLaneToProDrums(chartText, { fiveLaneDrums = null } = {}) {
  const source = String(chartText || "");
  if (!source) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const hadFinalEol = /\r?\n$/.test(source);
  const lines = source.split(/\r?\n/);
  if (hadFinalEol) lines.pop();
  const bodies = sectionBodies(lines);
  if (!bodies.size) return source;
  const wholeFive = isFiveLaneDrumChart(source, { fiveLaneDrums });

  // Which sections are source five-lane.
  const fiveSections = new Set();
  for (const [name, span] of bodies) {
    const body = lines.slice(span.start, span.end);
    if (hasFlagsInSection(body)) continue;
    if (hasN5InSection(body)) fiveSections.add(name);
    else if (wholeFive) fiveSections.add(name);
    else if (fiveLaneDrums === true && !hasFlagsInSection(body)) fiveSections.add(name);
  }
  if (!fiveSections.size) return source;

  // Collision lanes come only from the five-lane sections; an already-4-lane
  // section keeps its own pads and cymbal flags.
  const lanesByTick = new Map();
  const lanesBySectionTick = new Map();
  for (const [name, span] of bodies) {
    if (!fiveSections.has(name)) continue;
    const sectionLanes = new Map();
    lanesBySectionTick.set(name, sectionLanes);
    for (let i = span.start; i < span.end; i += 1) {
      const match = lines[i].match(N_LINE);
      if (!match) continue;
      const tick = Number(match[2]);
      const value = Number(match[4]);
      if (value < 1 || value > 5) continue;
      if (!lanesByTick.has(tick)) lanesByTick.set(tick, new Set());
      lanesByTick.get(tick).add(value);
      if (!sectionLanes.has(tick)) sectionLanes.set(tick, new Set());
      sectionLanes.get(tick).add(value);
    }
  }

  function planForTick(tick, section = "") {
    const lanes = lanesByTick.get(tick) || new Set();
    const has = (lane) => lanes.has(lane);
    const plan = {};
    for (let lane = 1; lane <= 5; lane += 1) plan[lane] = { out: lane === 5 ? 4 : lane, cymbal: null, drop: false };
    if (has(5)) {
      plan[5] = { out: 4, cymbal: false, drop: false };
      if (has(4)) {
        if (has(3)) {
          if (has(2)) {
            plan[2] = { out: 2, cymbal: true, drop: false };
            plan[3] = { out: 3, cymbal: false, drop: false };
            plan[4] = { out: 4, cymbal: false, drop: true };
            plan[5] = { out: 4, cymbal: false, drop: false };
          } else {
            plan[3] = { out: 2, cymbal: false, drop: false };
            plan[4] = { out: 3, cymbal: true, drop: false };
            plan[5] = { out: 4, cymbal: false, drop: false };
          }
        } else {
          plan[4] = { out: 3, cymbal: true, drop: false };
          plan[5] = { out: 4, cymbal: false, drop: false };
        }
      }
    }
    // The four-pad fold only drops N 4 in a section that also has N 5 here.
    // A section with just N 4 folds it to its normal green cymbal.
    if (plan[4].drop && !lanesBySectionTick.get(section)?.get(tick)?.has(5)) {
      plan[4] = { out: 4, cymbal: null, drop: false };
    }
    return plan;
  }

  const output = [];
  let section = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const header = line.match(HEADER);
    if (header) {
      section = header[1].trim();
      output.push(line);
      continue;
    }
    if (!DRUM_SECTIONS.has(section)) {
      output.push(line);
      continue;
    }
    if (!fiveSections.has(section)) {
      output.push(line);
      continue;
    }
    const match = line.match(N_LINE);
    if (!match) {
      output.push(line);
      continue;
    }
    const [, indent, tickText, eq, valueText, gap, sustain, tail] = match;
    const tick = Number(tickText);
    const value = Number(valueText);
    if (value >= 66 && value <= 68) continue; // regenerated below from the plan
    if (value >= 1 && value <= 5) {
      const plan = planForTick(tick, section);
      const mapped = plan[value];
      if (!mapped || mapped.drop) continue;
      const cymbal = mapped.cymbal === null ? value === 2 || value === 4 : mapped.cymbal;
      const outValue = mapped.out;
      output.push(`${indent}${tickText}${eq}${outValue}${gap}${sustain}${tail}`);
      if (cymbal && outValue >= 2 && outValue <= 4) {
        output.push(`${indent}${tickText}${eq}${64 + outValue}${gap}0${tail}`);
      }
      continue;
    }
    if (value >= 34 && value <= 38) {
      const lane = value - 33;
      const mapped = planForTick(tick, section)[lane];
      if (!mapped || mapped.drop) continue;
      output.push(`${indent}${tickText}${eq}${33 + mapped.out}${gap}${sustain}${tail}`);
      continue;
    }
    if (value >= 40 && value <= 44) {
      const lane = value - 39;
      const mapped = planForTick(tick, section)[lane];
      if (!mapped || mapped.drop) continue;
      output.push(`${indent}${tickText}${eq}${39 + mapped.out}${gap}${sustain}${tail}`);
      continue;
    }
    output.push(line);
  }
  return output.join(eol) + (hadFinalEol ? eol : "");
}
