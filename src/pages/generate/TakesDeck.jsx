import { useEffect, useLayoutEffect, useRef, useState } from "react";
import DensityStrip from "../../highway/DensityStrip.jsx";
import DifficultyRing, { ratingTitle } from "../../components/DifficultyRing.jsx";
import { DifficultyLine } from "../../components/DifficultyLine.jsx";
import { useRatings } from "../../services/ratings.js";
import DifficultyPanel from "./DifficultyPanel.jsx";
import SplitButton from "../../components/SplitButton.jsx";
import { DIFF } from "../../data/difficultyMetadata.js";
import {
  ALL_DESCRIPTOR_KNOBS,
  chartNps,
  DEFAULT_TIMING_DETECTOR_ID,
  descriptorKnobsForGenerator,
  formatNps,
  GENERATION_DIFFICULTIES,
  GENERATION_PRESETS,
  generatorHasNps,
  generatorHasSampling,
  generationPresetsFor,
  getGenerationPreset,
  resolveNpsControl,
  timingDetectorLabel,
  timingDetectorOptionFromResolved,
  timingSmoothingEnabledFromGeneration,
  usesOlderTimingSmoother,
} from "../../data/generationSettings.js";
import { I } from "../../icons.jsx";
import { isGuitarTake } from "../../../shared/finalSlots.js";
import { hasVocalNotes } from "../../../shared/partTracks.js";
import { FINAL_SLOT_ORDER, getVersionDifficulty } from "../../services/finalChart.js";
import { LiveGenerationTakeCard } from "./LiveGeneration.jsx";
import { PartIcon } from "./parts.jsx";
import { modelName, takeCardName } from "./takeNames.js";
import {
  generatorStemSetId,
  MIN_COMPARE_CHARTS,
} from "./useGenerateProject.js";
import { leadInText } from "./separationNames.js";
import { stemRowsFor } from "./stemSets.js";
import { stemLookLanes } from "./stemLook.js";
import { t, tn } from "../../i18n/index.js";

const SLOT_LETTERS = { easy: "E", medium: "M", hard: "H", expert: "X" };

// Edits stack on the take they were made from: one stack per line of edits,
// newest first, in the order of each stack's newest take.
function stackTakes(takes) {
  const byId = new Map(takes.map((version) => [version.id, version]));
  const rootOf = (version) => {
    let current = version;
    const seen = new Set();
    while (current.meta?.editedFromId && byId.has(current.meta.editedFromId) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.meta.editedFromId);
    }
    return current.id;
  };
  const stacks = new Map();
  for (const version of takes) {
    const root = rootOf(version);
    if (!stacks.has(root)) stacks.set(root, { id: root, members: [] });
    stacks.get(root).members.push(version);
  }
  return [...stacks.values()];
}

// A stack's place in the row once takes have been dragged, else null.
function stackPosition(stack) {
  const places = stack.members.map((version) => version.meta?.deckPosition).filter(Number.isFinite);
  return places.length ? Math.min(...places) : null;
}

// Takes dragged into place keep it; takes that never were (new ones) come
// first, newest first.
function orderStacks(stacks) {
  const fresh = stacks.filter((stack) => stackPosition(stack) == null);
  const placed = stacks.filter((stack) => stackPosition(stack) != null)
    .sort((a, b) => stackPosition(a) - stackPosition(b));
  return [...fresh, ...placed];
}

function slotTone(difficulty) {
  return GENERATION_DIFFICULTIES.find((option) => option.id === difficulty)?.tone || "red";
}

// One take can fill several final slots. The card wears the colour of the
// hardest slot it holds; the pip row spells out the full set.
function assignedSlotTone(finalSlots, versionId) {
  const filled = FINAL_SLOT_ORDER.filter((difficulty) => finalSlots[difficulty] === versionId);
  return filled.length ? slotTone(filled[filled.length - 1]) : null;
}

function settingNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function leadInTag(version) {
  const ms = Number(version.meta.leadInSilenceMs);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const seconds = ms / 1000;
  const label = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(2).replace(/0+$/g, "").replace(/\.$/, "");
  return { text: `+${label}s`, title: t("Lead-in silence: {seconds} seconds", { seconds: label }), mod: true };
}

const KNOB_COLORS = ["var(--fret-g)", "var(--fret-r)", "var(--fret-y)", "var(--fret-b)", "var(--fret-o)"];

// Sampling presets wear a temperature colour: safe is green, the default is
// neutral, wild is peach. Values off any preset are purple, like every
// other hand-set value.
const PRESET_TONES = { tight: "green", wild: "peach" };

function formatSetting(value) {
  return String(Number(value.toFixed(2)));
}

// The model a take came from, as the chip beside its difficulty.
function takeModel(version, generators, badgedGeneratorIds) {
  const generation = version.settings?.generation;
  if (version.source !== "generated" || !generation) return null;
  const generatorId = version.meta?.generatorId || generation.generatorId || "";
  const name = modelName(version, generators);
  return name ? { text: name, title: generatorId || name, tone: badgedGeneratorIds.has(generatorId) ? "amber" : null } : null;
}

// A generated take's full recipe as labelled rows. `compare` is what the deck
// checks across takes to highlight the values that set a take apart; `chips`
// replace the plain value where colour carries meaning.
function takeRecipe(version, generators = []) {
  const generation = version.settings?.generation;
  if (version.source !== "generated" || !generation) return null;
  const controls = generation.controls || {};
  const resolved = generation.resolved || {};

  const seed = resolved.seed ?? (controls.seedMode === "fixed" ? controls.seed : null);
  const leadIn = leadInTag(version)?.text || "0s";

  // A part take ran with its own sampling table (drums); older takes have
  // no part and read the shared one.
  const takePart = version.part || generation.part || "guitar";
  const savedPreset = getGenerationPreset(generation.presetId || controls.presetId, takePart);
  const temperature = settingNumber(resolved.temperature ?? controls.temperature) ?? savedPreset.temperature;
  const topP = settingNumber(resolved.topP ?? controls.topP) ?? savedPreset.topP;
  // Hand-typed values that land exactly on a preset read as that preset; a
  // part's table is checked first, the shared one catches older part takes.
  const matches = (item) => Math.abs(temperature - item.temperature) < 0.000001 && Math.abs(topP - item.topP) < 0.000001;
  const preset = matches(savedPreset)
    ? savedPreset
    : [...generationPresetsFor(takePart), ...GENERATION_PRESETS].find(matches);
  const presetName = preset?.name || generation.presetName || savedPreset.name;
  const sampling = !preset
    ? {
      value: `T ${formatSetting(temperature)} · P ${formatSetting(topP)}`,
      chips: [{ text: t("Custom"), tone: "purple" }],
      title: t("Temperature {temperature} · Top-p {topP}", { temperature, topP }),
      mod: true,
    }
    : {
      value: "",
      chips: [{ text: t(presetName), tone: PRESET_TONES[preset.id] || "neutral" }],
      title: t("{preset}: temperature {temperature} · top-p {topP}", { preset: t(presetName), temperature, topP }),
    };

  const timingDetector = controls.timingDetector || timingDetectorOptionFromResolved(resolved);
  let timing;
  if (timingDetector !== DEFAULT_TIMING_DETECTOR_ID) {
    timing = { value: timingDetectorLabel(timingDetector, { short: true }), title: timingDetectorLabel(timingDetector) };
  } else if (timingSmoothingEnabledFromGeneration(generation)) {
    timing = usesOlderTimingSmoother(generation)
      ? { value: t("old smooth"), title: t("Beat map from the previous smoother"), tone: "amber" }
      : { value: t("smooth"), title: t("Smoothed beat map") };
  } else {
    timing = { value: t("raw"), title: t("Beat map without smoothing"), mod: true };
  }

  // Models that read only the full mix (Lite) never used a separation.
  const generatorId = version.meta?.generatorId || generation.generatorId || "";
  const generator = generators.find((item) => item.id === generatorId) || null;
  const fullMix = generator?.capabilities?.usesStemCache === false;
  const allowedKnobs = generator
    ? descriptorKnobsForGenerator(generator)
    : takePart === "drums" || takePart === "vocals" ? [] : ALL_DESCRIPTOR_KNOBS;
  const allowedKnobIds = new Set(allowedKnobs.map((knob) => knob.id));
  const allowsNps = generator ? generatorHasNps(generator, takePart) : takePart === "guitar";
  const allowsSampling = generator ? generatorHasSampling(generator) : takePart !== "vocals";

  const knobValues = controls.knobs ?? resolved.knobs ?? {};
  const knobs = Object.keys(knobValues)
    .filter((id) => allowedKnobIds.has(id))
    .map((id, index) => {
      const knob = ALL_DESCRIPTOR_KNOBS.find((item) => item.id === id);
      return {
        name: knob?.name ? t(knob.name) : id,
        compact: knob?.compact || id.slice(0, 2),
        value: knobValues[id],
        color: KNOB_COLORS[index % KNOB_COLORS.length],
      };
    });
  // The notes-per-second target, on models that take one, sits with the style.
  const npsTarget = allowsNps ? resolveNpsControl(controls.nps ?? resolved.nps) : null;
  if (npsTarget != null) {
    knobs.push({ name: t("Notes per second"), compact: "NPS", value: formatNps(npsTarget), color: "var(--purple)" });
  }
  const setKnobs = knobs.filter((knob) => knob.value != null);
  const guidance = settingNumber(resolved.guidanceScale ?? controls.guidanceScale);
  const styleTitle = knobs.length
    ? knobs.map((knob) => `${knob.name} ${knob.value ?? t("auto")}`).join(" · ") + (setKnobs.length && guidance != null ? ` · ${t("strength {value}", { value: guidance })}` : "")
    : t("This model has no style controls");

  return [
    { key: "seed", label: t("Seed"), value: seed != null ? String(seed) : t("random") },
    { key: "lead", label: t("Lead-in"), value: leadIn, title: t("Lead-in silence: {seconds}", { seconds: leadIn }), faint: leadIn === "0s" },
    { key: "timing", label: t("Timing"), ...timing },
    fullMix
      ? { key: "audio", label: t("Audio"), value: t("Full mix"), title: t("Reads the full mix, no separation") }
      : { key: "audio", label: t("Audio"), value: t("Stems"), title: t("Reads the separated stems") },
    ...(allowsSampling
      ? [{ key: "sampling", label: t("Sampling"), full: true, compare: `${presetName}|${temperature}|${topP}`, ...sampling }]
      : []),
    {
      key: "style", label: t("Style"), full: true, title: styleTitle, compare: styleTitle,
      value: setKnobs.length ? "" : knobs.length ? t("auto") : t("none"),
      faint: !setKnobs.length,
      chips: setKnobs.map((knob) => ({ text: `${knob.compact} ${knob.value}`, color: knob.color })),
    },
  ];
}

// The card's rows: the recipe, with what the take came out as beside it. The
// lead-in goes with the audio, and only when there is one.
function cardRows(recipe, noteCount, nps) {
  const rows = Object.fromEntries((recipe || []).map((row) => [row.key, row]));
  const notes = { key: "notes", label: t("Notes"), value: noteCount ?? "–", faint: noteCount == null };
  const rate = {
    key: "nps", label: "NPS", value: nps != null ? formatNps(nps) : "–", faint: nps == null,
    title: t("Average notes per second, first note to last, chords count once"),
  };
  if (!recipe) return [notes, rate];
  const audio = {
    ...rows.audio,
    value: rows.lead.faint ? rows.audio.value : `${rows.audio.value} +${rows.lead.value}`,
    title: `${rows.audio.title}. ${rows.lead.title}`,
    diffKeys: ["audio", "lead"],
  };
  const made = rows.sampling ? [{ ...rows.sampling, full: false }, notes] : [{ ...notes, full: true }];
  return [rows.seed, rate, rows.timing, audio, ...made, rows.style];
}

function RecipeValue({ row }) {
  if (!row.chips?.length) return row.value;
  return (
    <>
      {row.chips.map((chip) => (
        <span
          key={chip.text}
          className={"recipe-chip" + (chip.tone ? ` tone-${chip.tone}` : "")}
          style={chip.color ? { "--chip": chip.color } : undefined}
        >
          {chip.text}
        </span>
      ))}
      {row.value && <span className="recipe-chip-note">{row.value}</span>}
    </>
  );
}

// Each stem's loudness over the song (see stemLookLanes, made in the worker),
// or null while it loads.
function useStemLevels(tablesPath, rowIds, onGone) {
  const [levels, setLevels] = useState(null);
  const key = rowIds.join(",");
  useEffect(() => {
    setLevels(null);
    if (!tablesPath) return undefined;
    let cancelled = false;
    stemLookLanes(tablesPath, rowIds)
      .then((next) => {
        if (!cancelled) setLevels(next);
      })
      .catch(() => {
        if (!cancelled) onGone?.();
      });
    return () => {
      cancelled = true;
    };
  }, [tablesPath, key]);
  return levels;
}

// A separation's stems as small lanes, one per stem in its color, so the card
// shows what the stage will play. A stem the separation lacks is an empty lane.
function StemLanes({ rows, levels }) {
  return (
    <div className="sep-lanes">
      {rows.map((stem) => {
        const level = levels?.[stem.id];
        const gone = levels && !level;
        return (
          <div
            key={stem.id}
            className={"sep-lane" + (gone ? " is-missing" : "")}
            style={{ "--stem": stem.color }}
          >
            <span className="sep-lane-name" title={gone ? t("Not in this separation") : undefined}>{t(stem.label)}</span>
            <svg className="sep-lane-bars" viewBox={`0 0 ${level?.length || 1} 2`} preserveAspectRatio="none" aria-hidden="true">
              {level && Array.from(level, (v, x) => {
                const h = Math.max(0.06, v * 2);
                return <rect key={x} x={x + 0.15} y={1 - h / 2} width={0.7} height={h} />;
              })}
            </svg>
          </div>
        );
      })}
    </div>
  );
}

// One lead-in's separation. Separating the same song again gives the same
// stems, so a lead-in has one; it only needs redoing when it's missing a stem
// this model has now (piano).
function SeparationCard({ row, rows, stemSetId, onStage, separating, busy, canSeparate, modelsLoading, showing, onView, onSeparate, onGone }) {
  const tablesPath = row.artifact?.stemSets?.[stemSetId]?.melTables?.path || "";
  const levels = useStemLevels(row.separated ? tablesPath : "", rows.map((stem) => stem.id), onGone);
  const missing = levels ? rows.filter((stem) => !levels[stem.id]) : [];
  const name = leadInText(row.transform.label);
  const viewable = row.separated && !separating;
  const action = separating ? null : !row.separated ? t("Separate now") : missing.length ? t("Separate again") : null;
  return (
    <div
      className={
        "sep-card" +
        (onStage && viewable ? " selected" : "") +
        (row.current ? " is-current" : "") +
        (viewable ? "" : " is-empty")
      }
      onClick={viewable ? onView : undefined}
      role={viewable ? "button" : undefined}
      aria-pressed={viewable ? onStage : undefined}
      tabIndex={viewable && showing ? 0 : -1}
      onKeyDown={(e) => {
        if (viewable && e.key === "Enter") {
          e.preventDefault();
          onView();
        }
      }}
    >
      <div className="sep-card-top">
        <b>{name}</b>
        {row.current && <span className="sep-card-use" title={t("New charts use this. It follows the Lead-in silence setting.")}>{t("In use")}</span>}
      </div>
      {separating ? (
        <div className="sep-card-empty" aria-live="polite">
          <div className="gen-progressbar sm" aria-hidden="true"><i className="indeterminate" /></div>
          <span>{t("Separating stems…")}</span>
        </div>
      ) : row.separated ? (
        <StemLanes rows={rows} levels={levels} />
      ) : (
        <div className="sep-card-empty">
          <b>{row.cleared ? t("Separation files cleared") : t("Not separated yet")}</b>
          <span>{row.cleared ? t("The next chart separates it again.") : t("Its first chart separates it.")}</span>
        </div>
      )}
      <div className="sep-card-foot">
        <span className={"sep-card-takes" + (row.takes ? "" : " faint")}>{tn(row.takes, "{count} take", "{count} takes")}</span>
        {action && (
          <button
            type="button"
            className="take-action"
            onClick={(e) => {
              e.stopPropagation();
              onSeparate();
            }}
            disabled={busy || !canSeparate}
            tabIndex={showing ? 0 : -1}
            title={
              modelsLoading
                ? t("Checking models…")
                : !canSeparate
                  ? t("Choose media first")
                  : row.separated
                    ? t("Made before {stems} had its own stem", { stems: missing.map((stem) => t(stem.label)).join(", ") })
                    : undefined
            }
          >
            {action}
          </button>
        )}
      </div>
    </div>
  );
}

function DemucsPanel({ project, showing }) {
  const {
    busy,
    busyAction,
    demucsViewId,
    setDemucsViewId,
    demucsAudition,
    activeDemucsId,
    prepareDemucsSeparation,
    separationLeadIns,
    sourceAudioFile,
    partGenerator,
    modelsLoading,
  } = project;
  const [error, setError] = useState("");
  const [separatingKey, setSeparatingKey] = useState("");
  const stemSetId = generatorStemSetId(partGenerator);
  const rows = stemRowsFor(stemSetId);
  const separated = separationLeadIns.filter((row) => row.separated);
  const shownId = [demucsViewId, demucsAudition?.id, activeDemucsId]
    .find((id) => id && separated.some((row) => row.artifact.id === id)) || separated[0]?.artifact.id;
  const separatingNow = busyAction === "separating";

  const separate = async (row) => {
    setError("");
    setSeparatingKey(row.key);
    try {
      await prepareDemucsSeparation({
        id: row.artifact?.id || "",
        name: row.artifact?.name || "",
        makeActive: row.current,
        sourceTransform: row.transform,
      });
    } catch (err) {
      setError(err.message || t("Separation failed."));
    } finally {
      setSeparatingKey("");
    }
  };

  return (
    <>
      <div className="sep-list">
        {separationLeadIns.map((row) => (
          <SeparationCard
            key={row.key}
            row={row}
            rows={rows}
            stemSetId={stemSetId}
            onStage={row.artifact?.id === shownId}
            separating={separatingNow && (separatingKey ? separatingKey === row.key : row.current)}
            busy={busy}
            canSeparate={Boolean(sourceAudioFile) && !modelsLoading}
            modelsLoading={modelsLoading}
            showing={showing}
            onView={() => setDemucsViewId(row.artifact.id)}
            onSeparate={() => separate(row)}
            onGone={() => project.noteTablesGone(row.artifact, stemSetId)}
          />
        ))}
      </div>
      {error && <div className="demucs-error">{error}</div>}
    </>
  );
}

export default function TakesDeck({ project, parts = null, highwayRef = null }) {
  const {
    importedSong,
    busy,
    busyAction,
    candidateVersions,
    cleanedFinalSlots,
    finalSlotVersions,
    finalFilledCount,
    finalReadyLabel,
    updateFinalSlot,
    removeCandidate,
    previewMode,
    previewVersion,
    setLiveStageFocused,
    showingLiveStage,
    selectedSingleVersion,
    compareSelection,
    toggleCompareSelection,
    toggleCompareMode,
    handleExportFinal,
    handleSaveFinalToLibrary,
    librarySavedAt,
    finalTimingIssue,
    songId,
    difficultyName,
    selectedPreset,
    deckTab,
    setDeckTab,
    demucsAuditionMode,
    setDemucsAuditionMode,
    reuseVersionSettings,
    reusedFrom,
    justGeneratedId,
  } = project;
  const badgedGeneratorIds = new Set((project.generators || []).filter((generator) => generator.badge).map((generator) => generator.id));

  // Hovering a FINAL chip highlights the take card that fills that slot, so
  // the chip↔card link reads without any extra chrome.
  const [highlightVersionId, setHighlightVersionId] = useState("");

  const generating = busyAction === "generating";
  const savingLibrary = busyAction === "saving-library";

  // Flash a "Saved" confirmation on the deck button for a beat after a
  // successful library write, then settle back to the resting label.
  const [justSavedLibrary, setJustSavedLibrary] = useState(false);
  useEffect(() => {
    if (!librarySavedAt) return undefined;
    setJustSavedLibrary(true);
    const timer = setTimeout(() => setJustSavedLibrary(false), 2200);
    return () => clearTimeout(timer);
  }, [librarySavedAt]);

  const fallbackDuration = importedSong?.meta?.durationSec || 0;
  const showingDemucs = deckTab === "demucs";
  const other = parts && !parts.isGuitar ? parts.other : null;
  const onPart = Boolean(other);
  // Vocals: one take serves every difficulty, so the deck offers one choice
  // (a Final toggle per card, one chip in the strip), not four slots.
  const vocalsPart = other?.id === "vocals";
  // A run in flight shows as a card on its own part's takes.
  const runOnThisPart = generating && (project.genRun?.part || "guitar") === (other?.id || "guitar");
  const liveCardShown = runOnThisPart && (onPart || Boolean(project.track));
  // The deck shows the picked part's takes and final slots. The compare
  // marks are shared: a guitar take and a drum take compare side by side.
  // Guitar takes are the versions that chart guitar. An imported chart with
  // none stays the song's chart and does not appear here.
  const takesNewestFirst = onPart ? [...other.takes].reverse() : [...candidateVersions].reverse().filter(isGuitarTake);
  const partSlots = onPart ? other.slots : cleanedFinalSlots;
  const partSlotVersions = onPart
    ? Object.fromEntries(FINAL_SLOT_ORDER.map((difficulty) => [difficulty, takesNewestFirst.find((v) => v.id === partSlots[difficulty]) || null]))
    : finalSlotVersions;
  const setPartSlot = onPart ? other.setSlot : updateFinalSlot;
  // Clicking a drum, bass or vocals take shows it alone, as clicking a guitar
  // take does, and leaves a run's live board.
  const previewTake = onPart
    ? (id) => {
      other.select(id);
      setLiveStageFocused(false);
      if (previewMode === "compare") project.exitCompare();
    }
    : previewVersion;
  const removeTakes = onPart ? other.remove : removeCandidate;
  const selectedTakeId = onPart
    ? previewMode === "single" && !showingLiveStage ? other.selectedId : ""
    : !showingLiveStage && previewMode === "single" ? selectedSingleVersion?.id : "";
  const holdsSlot = (version) => FINAL_SLOT_ORDER.some((difficulty) => partSlots[difficulty] === version.id);
  // The strip's single vocals chip shows the take the export writes: the
  // hardest filled slot's (shared/partTracks.js).
  const finalChipTake = (() => {
    if (!vocalsPart) return null;
    for (const difficulty of [...FINAL_SLOT_ORDER].reverse()) {
      const id = partSlots[difficulty];
      if (id) return takesNewestFirst.find((v) => v.id === id) || null;
    }
    return null;
  })();
  const finalChipTitle = finalChipTake
    ? t("Final vocals: {take}, click to preview", { take: finalChipTake.name })
    : t("Final vocals: empty");

  const [openStacks, setOpenStacks] = useState(() => new Set());
  const updateMeta = onPart ? other.updateMeta : project.updateTakeMeta;
  const orderedStacks = orderStacks(stackTakes(takesNewestFirst));

  // Drag a card (or a stack) along the row to put it where you like. The
  // pointer's place along the row picks the spot, so letting go anywhere
  // (between cards, past either end, out over the sidebar) drops it there.
  // Near the row's ends it scrolls; Escape puts the take back.
  const [drag, setDrag] = useState(null); // { id, at }: at = its index among the others
  const justDragged = useRef(false);
  const stackIds = orderedStacks.map((stack) => stack.id);
  // The row with the dragged take moved, or null when nothing would move.
  const draggedOrder = (state) => {
    if (!state) return null;
    const ids = stackIds.filter((id) => id !== state.id);
    ids.splice(state.at, 0, state.id);
    return ids.join() === stackIds.join() ? null : ids;
  };
  const saveOrder = (ids) => {
    if (!ids) return;
    const patch = {};
    ids.forEach((id, index) => {
      for (const version of orderedStacks.find((stack) => stack.id === id).members) patch[version.id] = { deckPosition: index };
    });
    void updateMeta(patch);
  };
  // The landing bar sits on the left of the take that will follow the
  // dropped one (on the right of the last take when it goes at the end).
  const landing = (() => {
    const ids = draggedOrder(drag);
    if (!ids) return null;
    const next = ids[ids.indexOf(drag.id) + 1];
    return next ? { id: next, side: "before" } : { id: ids[ids.length - 2], side: "after" };
  })();
  const startDrag = (stack) => (e) => {
    if (e.button !== 0 || renaming || e.target.closest("button, input, select, label, a, textarea")) return;
    const node = e.currentTarget;
    const row = rowRef.current;
    if (!row) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let x = startX;
    let y = startY;
    let ghost = null;
    let state = null;
    let frame = 0;
    const place = () => {
      const others = [...row.querySelectorAll(":scope > [data-stack-id]")].filter((el) => el.dataset.stackId !== stack.id);
      const at = others.filter((el) => {
        const box = el.getBoundingClientRect();
        return box.left + box.width / 2 < x;
      }).length;
      if (!state || state.at !== at) {
        state = { id: stack.id, at };
        setDrag(state);
      }
    };
    // Held near (or past) an end of the row, the row scrolls that way.
    const scroll = () => {
      const box = row.getBoundingClientRect();
      const edge = 80;
      const push = x < box.left + edge ? x - (box.left + edge) : x > box.right - edge ? x - (box.right - edge) : 0;
      if (push) {
        row.scrollLeft += Math.sign(push) * Math.min(26, 3 + Math.abs(push) / 5);
        place();
      }
      frame = requestAnimationFrame(scroll);
    };
    const move = (ev) => {
      x = ev.clientX;
      y = ev.clientY;
      if (!ghost) {
        if (Math.hypot(x - startX, y - startY) < 6) return;
        const box = node.getBoundingClientRect();
        ghost = node.cloneNode(true);
        ghost.classList.remove("is-dragging", "drop-before", "drop-after", "just-added", "is-highlight");
        ghost.classList.add("take-drag-ghost");
        ghost.removeAttribute("data-stack-id");
        // A copied canvas comes out blank; paint the density strips across.
        const sources = node.querySelectorAll("canvas");
        ghost.querySelectorAll("canvas").forEach((canvas, index) => {
          if (sources[index]?.width) canvas.getContext("2d")?.drawImage(sources[index], 0, 0);
        });
        Object.assign(ghost.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
        (node.closest(".gen-screen") || document.body).appendChild(ghost);
        document.documentElement.classList.add("is-dragging-take");
        frame = requestAnimationFrame(scroll);
      }
      ghost.style.transform = `translate(${x - startX}px, ${y - startY}px) rotate(-1.5deg)`;
      place();
    };
    const finish = (keep) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", drop);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape, true);
      cancelAnimationFrame(frame);
      document.documentElement.classList.remove("is-dragging-take");
      if (ghost) {
        ghost.remove();
        // The release isn't also a click on the card under it.
        justDragged.current = true;
        setTimeout(() => { justDragged.current = false; }, 60);
      }
      if (keep) saveOrder(draggedOrder(state));
      setDrag(null);
    };
    const drop = () => finish(true);
    const cancel = () => finish(false);
    const escape = (ev) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape, true);
  };
  const dragProps = (stack) => ({ "data-stack-id": stack.id, onPointerDown: startDrag(stack) });
  const dragClass = (stack) =>
    drag?.id === stack.id ? " is-dragging" : landing?.id === stack.id ? ` drop-${landing.side}` : "";

  // Double-click a take's name to give it your own. An empty name brings
  // back the one the app gave it.
  const [renaming, setRenaming] = useState(null);
  const commitRename = () => {
    if (!renaming) return;
    const text = renaming.text.trim();
    const take = takesNewestFirst.find((v) => v.id === renaming.id);
    setRenaming(null);
    if (!take) return;
    const made = takeCardName({ ...take, meta: { ...take.meta, customName: "" } }, project.generators || []);
    const customName = text && text !== made ? text : null;
    if ((take.meta?.customName || null) !== customName) void updateMeta({ [take.id]: { customName } });
  };

  const toggleStack = (id) => setOpenStacks((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  // Export and Save with nothing assigned show where the final chart is
  // picked: the viewed take (else the newest) scrolls into view, then its
  // E M H X pips and the Final strip pulse.
  const rowRef = useRef(null);
  // The take whose difficulty is open: its card stays and the rest of the row
  // gives way to the breakdown.
  const [detail, setDetail] = useState({ songId, id: "" }); // imported takes have the same ids in every song
  const detailId = detail.songId === songId ? detail.id : "";
  const comparedTakes = previewMode === "compare" ? project.selectedCompareVersions || [] : [];
  const ratingOf = useRatings([...takesNewestFirst, ...comparedTakes], songId);
  const detailTake = takesNewestFirst.find((v) => v.id === detailId && ratingOf(v)) || null;
  const detailScroll = useRef(0);
  const openDetail = (id) => {
    detailScroll.current = rowRef.current?.scrollLeft || 0;
    setDetail({ songId, id });
    // The breakdown follows the stage, so its take goes there.
    if (previewMode !== "compare" && selectedTakeId !== id) previewTake(id);
  };
  const closeDetail = () => setDetail({ songId, id: "" });
  const detailOpen = Boolean(detailTake);
  useLayoutEffect(() => {
    if (!detailOpen && rowRef.current) rowRef.current.scrollLeft = detailScroll.current;
  }, [detailOpen]);
  const cardRefs = useRef(new Map());
  const [nudgedId, setNudgedId] = useState("");
  const nudgeRun = useRef(0);
  useEffect(() => () => { nudgeRun.current += 1; }, []);
  // A take can go in the final chart when it has something to export: its
  // chart text, or, on vocals, sung notes (a Lyrics-tab take has those and
  // no chart).
  const isAssignable = (v) => (vocalsPart
    ? Boolean(hasVocalNotes(v.vocals)) || Boolean(v.chart?.text)
    : onPart ? Boolean(v.chart?.text) : isGuitarTake(v));
  const assignableTakes = takesNewestFirst.filter(isAssignable);
  // The final chart can also be all parts: a song with no guitar difficulties
  // exports on its drums, bass or vocals slots.
  const finalHasSomething = finalFilledCount || project.finalHasParts;
  const finalBlocked = busy || !songId || Boolean(finalTimingIssue) || (!finalFilledCount && !project.finalHasParts && !assignableTakes.length);
  const showWhereToAssign = () => {
    const viewed = previewMode === "single" && !showingLiveStage ? selectedSingleVersion : null;
    const target = assignableTakes.find((v) => v.id === viewed?.id) || assignableTakes[0];
    if (!target) return;
    project.setStatusMsg(vocalsPart
      ? t("Click the mic on a take to put it in the final chart.")
      : t("Pick E, M, H or X on a take to put it in the final chart."));
    const run = ++nudgeRun.current;
    setNudgedId("");
    const pulse = () => {
      if (run !== nudgeRun.current) return;
      requestAnimationFrame(() => {
        if (run !== nudgeRun.current) return;
        setNudgedId(target.id);
        setTimeout(() => run === nudgeRun.current && setNudgedId(""), 1700);
      });
    };
    const card = cardRefs.current.get(target.id);
    const row = rowRef.current;
    if (!card || !row) return pulse();
    const box = card.getBoundingClientRect();
    const view = row.getBoundingClientRect();
    if (box.left >= view.left - 1 && box.right <= view.right + 1) return pulse();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      row.removeEventListener("scrollend", finish);
      pulse();
    };
    row.addEventListener("scrollend", finish);
    setTimeout(finish, 1200);
    card.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    return undefined;
  };
  const recipesById = new Map(
    takesNewestFirst.map((v) => [v.id, takeRecipe(v, project.generators || [])])
  );
  // Every card shows its whole recipe; with two or more generated takes, the
  // values that differ between them are the bright ones.
  const recipes = [...recipesById.values()].filter(Boolean);
  const differingKeys = new Set(
    recipes.length >= 2
      ? recipes[0]
        .filter((row) => recipes.some((rows) => {
          const other = rows.find((item) => item.key === row.key);
          return (other?.compare ?? other?.value) !== (row.compare ?? row.value);
        }))
        .map((row) => row.key)
      : []
  );

  const renderCard = (v, { stack = null, member = false, unit = null } = {}) => {
    const removable = v.source !== "imported-chart";
    const assignable = isAssignable(v);
    const inCompare = compareSelection.includes(v.id);
    // Vocals compare too, as bands over the highways.
    const comparable = true;
    const isSelected = selectedTakeId === v.id;
    const sparkNotes = v.track?.notes || [];
    const nps = chartNps(sparkNotes);
    // Older takes saved a zero duration; their last note stands in.
    const sparkDuration = v.meta?.durationSec || fallbackDuration
      || (sparkNotes.length ? sparkNotes[sparkNotes.length - 1].endTime || sparkNotes[sparkNotes.length - 1].time : 0);
    const recipe = recipesById.get(v.id);
    const rating = ratingOf(v);
    const model = takeModel(v, project.generators || [], badgedGeneratorIds);
    const difficulty = getVersionDifficulty(v, project.diff);
    const reusable = v.source === "generated" && Boolean(v.settings?.generation) && !onPart;
    // Vocals wear the purple accent, not a difficulty tone, and their one
    // choice is a Final toggle in place of the four pips.
    const holds = holdsSlot(v);
    const finalTone = vocalsPart ? (holds ? "purple" : null) : assignedSlotTone(partSlots, v.id);
    const finalTitle = !assignable
      ? t("This take has no exportable chart")
      : holds
        ? t("Take it out of the final chart")
        : t("Use this take in the final chart");
    const stackOpen = stack && openStacks.has(stack.id);
    return (
      <div
        key={v.id}
        ref={(node) => {
          if (node) cardRefs.current.set(v.id, node);
          else cardRefs.current.delete(v.id);
        }}
        className={
          "take-card" +
          (finalTone ? ` is-final tone-${finalTone}` : "") +
          (isSelected ? " selected" : "") +
          (inCompare ? " in-compare" : "") +
          (member ? " is-stack-member" : "") +
          (unit ? dragClass(unit) : "") +
          (highlightVersionId === v.id ? " is-highlight" : "") +
          (justGeneratedId === v.id ? " just-added" : "")
        }
        onClick={(e) => {
          if (e.shiftKey && comparable) toggleCompareSelection(v.id);
          else previewTake(v.id);
        }}
        role="button"
        aria-pressed={isSelected}
        tabIndex={showingDemucs ? -1 : 0}
        {...(unit ? dragProps(unit) : {})}
        // Enter picks the take; Space is left to play and pause, so
        // a card still focused after a shift-click doesn't close compare.
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            previewTake(v.id);
          }
        }}
      >
        <div className="take-card-top">
          <span className="version-badge">{v.badge}</span>
          {renaming?.id === v.id ? (
            <input
              className="take-name-input"
              value={renaming.text}
              autoFocus
              onFocus={(e) => e.target.select()}
              onChange={(e) => setRenaming({ id: v.id, text: e.target.value })}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") setRenaming(null);
              }}
              onBlur={commitRename}
              onClick={(e) => e.stopPropagation()}
              placeholder={takeCardName({ ...v, meta: { ...v.meta, customName: "" } }, project.generators || [])}
              aria-label={t("Take name")}
              maxLength={80}
            />
          ) : (
            <span
              className="take-name"
              title={t("{name} · double-click to rename", { name: takeCardName(v, project.generators || []) })}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setRenaming({ id: v.id, text: takeCardName(v, project.generators || []) });
              }}
            >
              {takeCardName(v, project.generators || [])}
            </span>
          )}
          <div className="take-card-actions">
            {stack && (
              <button
                type="button"
                className={"take-stack-toggle" + (stackOpen ? " open" : "")}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleStack(stack.id);
                }}
                aria-expanded={stackOpen}
                title={stackOpen
                  ? t("Fold the versions back into one card")
                  : tn(stack.members.length - 1, "{count} more version of this take", "{count} more versions of this take")}
                tabIndex={showingDemucs ? -1 : 0}
              >
                <I.layers /> {stack.members.length}
              </button>
            )}
            {removable && (
              <button
                className="take-delete"
                onClick={(e) => {
                  e.stopPropagation();
                  removeTakes(v);
                }}
                disabled={busy}
                title={t("Remove take")}
                aria-label={t("Remove {take}", { take: v.name })}
                tabIndex={showingDemucs ? -1 : 0}
              >
                <I.trash />
              </button>
            )}
            <label
              className="take-check"
              title={t("Mark for compare")}
              onClick={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                checked={inCompare}
                disabled={!comparable}
                onChange={() => toggleCompareSelection(v.id)}
                aria-label={t("Compare {take}", { take: v.name })}
                tabIndex={showingDemucs ? -1 : 0}
              />
            </label>
          </div>
        </div>
        {sparkNotes.length > 0 && sparkDuration > 0 && (
          <div className="take-spark" aria-hidden="true">
            {rating
              ? <DifficultyLine items={[{ take: v, rating }]} duration={sparkDuration} barWidth={5} top={Math.max(3, ...rating.line)} solos={v.track?.solos} />
              : <DensityStrip lanes={[{ notes: sparkNotes, solos: v.track?.solos }]} duration={sparkDuration} />}
          </div>
        )}
        <div className="take-meta-line">
          {!vocalsPart && (
            <span className={`take-tag tone-${slotTone(difficulty)}`}>{DIFF[difficulty]?.name || difficulty}</span>
          )}
          {model && (
            <span className={"take-model" + (model.tone ? ` tone-${model.tone}` : "")} title={model.title}>
              {model.text}
            </span>
          )}
          <button
            type="button"
            className="take-difficulty"
            title={rating ? `${ratingTitle(rating)} · ${detailId === v.id ? t("click to close") : t("click for details")}` : ratingTitle(null)}
            aria-expanded={detailId === v.id}
            disabled={!rating}
            tabIndex={showingDemucs ? -1 : 0}
            onClick={(e) => {
              e.stopPropagation();
              if (detailId === v.id) closeDetail();
              else openDetail(v.id);
            }}
          >
            <DifficultyRing rating={rating} />
          </button>
        </div>
        <dl className="take-recipe">
          {cardRows(recipe, v.noteCount || v.track ? v.noteCount || 0 : null, nps).map((row) => (
            <div
              key={row.key}
              className={
                `recipe-row recipe-${row.key}` +
                (row.full ? " full" : "") +
                ((row.diffKeys || [row.key]).some((key) => differingKeys.has(key)) ? " is-diff" : "") +
                (row.mod ? " mod" : "") +
                (row.faint ? " faint" : "") +
                (row.chips?.length ? " has-chips" : "") +
                (row.tone ? ` tone-${row.tone}` : "")
              }
              title={row.title}
            >
              <dt>{row.label}</dt>
              <dd><RecipeValue row={row} /></dd>
            </div>
          ))}
        </dl>
        {!recipe && (
          <p className="take-recipe-none">
            {v.source === "imported-chart"
              ? t("From the imported chart")
              : v.vocals?.source === "lyrics"
                ? v.settings?.model === "Word-timed lyrics" ? t("From lyrics, each word timed to the voice") : t("From lyrics with times, no model")
                : v.meta?.edited ? t("An edit of a chart made outside Autochart")
                : t("Made outside Autochart")}
          </p>
        )}
        <div className="take-foot">
          <div className="take-actions-row" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={"take-action" + (reusedFrom?.id === v.id ? " is-current" : "")}
              onClick={() => reuseVersionSettings(v.id)}
              disabled={busy || !reusable}
              title={reusable ? t("Load this take's settings, seed included, into the console") : t("This take wasn't generated here")}
              tabIndex={showingDemucs ? -1 : 0}
            >
              <I.reuse /> {t("Use settings")}
            </button>
          </div>
          <div className={"take-pips" + (nudgedId === v.id ? " is-nudged" : "")} onClick={(e) => e.stopPropagation()}>
            {vocalsPart ? (
              <button
                type="button"
                className={"take-pip tone-purple" + (holds ? " on" : "")}
                onClick={() => other.setFinal(holds ? "" : v.id)}
                disabled={busy || !assignable}
                title={finalTitle}
                aria-label={finalTitle}
                aria-pressed={holds}
                tabIndex={showingDemucs ? -1 : 0}
              >
                <PartIcon part="vocals" />
              </button>
            ) : FINAL_SLOT_ORDER.map((slot) => {
              const tone = slotTone(slot);
              const on = partSlots[slot] === v.id;
              return (
                <button
                  key={slot}
                  className={`take-pip tone-${tone}` + (on ? " on" : "")}
                  onClick={() => setPartSlot(slot, on ? "" : v.id)}
                  disabled={busy || !assignable}
                  title={
                    !assignable
                      ? t("This take has no exportable chart")
                      : on
                        ? t("Clear final {difficulty}", { difficulty: DIFF[slot]?.name || slot })
                        : t("Use for final {difficulty}", { difficulty: DIFF[slot]?.name || slot })
                  }
                  aria-pressed={on}
                  tabIndex={showingDemucs ? -1 : 0}
                >
                  {SLOT_LETTERS[slot]}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  // A take with edits shows one card: the version in the final chart, else
  // the newest. Opened, the other versions follow it in a tray.
  const renderStack = (stack) => {
    if (stack.members.length === 1) return renderCard(stack.members[0], { unit: stack });
    const lead = stack.members.find(holdsSlot) || stack.members[0];
    const open = openStacks.has(stack.id);
    return (
      <div
        key={stack.id}
        className={"take-stack" + (open ? " open" : "") + dragClass(stack)}
        data-count={Math.min(stack.members.length - 1, 2)}
        {...dragProps(stack)}
      >
        {renderCard(lead, { stack })}
        {open && stack.members.filter((v) => v !== lead).map((v) => renderCard(v, { member: true }))}
      </div>
    );
  };

  return (
    <section className="takes-deck">
      <div className="takes-deck-head">
        <div className="segmented deck-tabs" role="tablist" aria-label={t("Generation deck")}>
          <button
            className={deckTab === "takes" ? "active" : ""}
            onClick={() => setDeckTab("takes")}
            role="tab"
            aria-selected={deckTab === "takes"}
          >
            {t("Takes")} <span>{takesNewestFirst.length}</span>
          </button>
          <button
            className={showingDemucs ? "active" : ""}
            onClick={() => setDeckTab("demucs")}
            role="tab"
            aria-selected={showingDemucs}
          >
            {t("Separation")} <span>{project.separationLeadIns.filter((row) => row.separated).length}</span>
          </button>
        </div>

        {!showingDemucs ? (
          <>
            <div className={"final-strip" + (nudgedId ? " is-nudged" : "")} title={t("Final chart · {count} assigned", { count: finalReadyLabel })}>
              <span className="final-strip-label">{t("Final")}</span>
              {vocalsPart ? (
                <button
                  className={"final-chip tone-purple" + (finalChipTake ? " filled" : "")}
                  onMouseEnter={() => finalChipTake && setHighlightVersionId(finalChipTake.id)}
                  onMouseLeave={() => setHighlightVersionId("")}
                  onClick={() => finalChipTake && previewTake(finalChipTake.id)}
                  disabled={!finalChipTake}
                  title={finalChipTitle}
                  aria-label={finalChipTitle}
                >
                  <PartIcon part="vocals" />
                </button>
              ) : FINAL_SLOT_ORDER.map((difficulty) => {
                const assigned = partSlotVersions[difficulty];
                const tone = slotTone(difficulty);
                return (
                  <button
                    key={difficulty}
                    className={`final-chip tone-${tone}` + (assigned ? " filled" : "")}
                    onMouseEnter={() => assigned && setHighlightVersionId(assigned.id)}
                    onMouseLeave={() => setHighlightVersionId("")}
                    onClick={() => assigned && previewTake(assigned.id)}
                    disabled={!assigned}
                    title={
                      assigned
                        ? t("{difficulty}: {take} — click to preview", { difficulty: DIFF[difficulty]?.name || difficulty, take: assigned.name })
                        : t("{difficulty}: empty", { difficulty: DIFF[difficulty]?.name || difficulty })
                    }
                    aria-label={assigned
                      ? t("Final {difficulty} slot, {take}", { difficulty: DIFF[difficulty]?.name || difficulty, take: assigned.name })
                      : t("Final {difficulty} slot, empty", { difficulty: DIFF[difficulty]?.name || difficulty })}
                  >
                    {SLOT_LETTERS[difficulty]}
                  </button>
                );
              })}
            </div>
            {finalTimingIssue && (
              <span className="final-timing-warning" title={finalTimingIssue}>{t("Timing mismatch")}</span>
            )}

            <SplitButton
              kind="library"
              className="deck-save-library"
              placement="up"
              stateClass={savingLibrary ? "is-saving" : justSavedLibrary ? "just-saved" : ""}
              icon={
                savingLibrary ? (
                  <span className="cta-spinner" aria-hidden="true" />
                ) : justSavedLibrary ? (
                  <span className="save-check-pop" aria-hidden="true"><I.check /></span>
                ) : (
                  <I.check />
                )
              }
              label={(format, ran) =>
                savingLibrary
                  ? t(ran.savingLabel)
                  : justSavedLibrary
                    ? t(ran.savedLabel)
                    : t(format.saveLabel)
              }
              ariaLabel={(format, ran) =>
                savingLibrary
                  ? t("Saving final chart to {library}", { library: ran.libraryName })
                  : justSavedLibrary
                    ? t("Saved final chart to {library}", { library: ran.libraryName })
                    : t("Save final chart to {library}", { library: format.libraryName })
              }
              disabled={finalBlocked}
              blockedTitle={
                !songId
                  ? t("Import and save a song first")
                  : !finalHasSomething
                    ? t("Assign at least one difficulty")
                    : finalTimingIssue || ""
              }
              onAction={(formatId, event) =>
                finalHasSomething ? handleSaveFinalToLibrary(formatId, event) : showWhereToAssign()
              }
            />

            <SplitButton
              kind="export"
              className="deck-export"
              placement="up"
              icon={<I.upload />}
              label={busyAction === "exporting" ? t("Exporting…") : t("Export")}
              disabled={finalBlocked}
              blockedTitle={
                !songId
                  ? t("Import and save a song first")
                  : !finalHasSomething
                    ? t("Assign at least one difficulty")
                    : finalTimingIssue || ""
              }
              onAction={(formatId, event) =>
                finalHasSomething ? handleExportFinal(formatId, event) : showWhereToAssign()
              }
            />

            <button
              className={"deck-compare-btn" + (previewMode === "compare" ? " active" : "")}
              onClick={toggleCompareMode}
              disabled={previewMode !== "compare" && compareSelection.length < MIN_COMPARE_CHARTS}
              title={
                previewMode === "compare"
                  ? t("Back to single preview")
                  : compareSelection.length < MIN_COMPARE_CHARTS
                    ? t("Check at least two takes to compare")
                    : undefined
              }
            >
              {previewMode === "compare" ? <><I.close /> {t("Comparing")}</> : t("Compare ({count})", { count: compareSelection.length })}
            </button>
          </>
        ) : (
          <>
            <div className="demucs-headline">
              <span>{t("New charts use")}</span>
              <b>{leadInText(project.separationLeadIns.find((row) => row.current)?.transform.label)}</b>
            </div>
            <button
              className={"deck-compare-btn" + (demucsAuditionMode === "compare" ? " active" : "")}
              onClick={() => setDemucsAuditionMode(demucsAuditionMode === "compare" ? "single" : "compare")}
              disabled={busy}
              title={demucsAuditionMode === "compare" ? t("Back to playing one stem") : t("Compare two separated stems")}
            >
              {demucsAuditionMode === "compare" ? <><I.close /> {t("Comparing")}</> : t("Compare")}
            </button>
          </>
        )}
      </div>

      <div className="deck-body">
        <div className={"deck-pane" + (!showingDemucs ? " active" : "") + (detailTake ? " has-detail" : "")}
          aria-hidden={showingDemucs}
          onKeyDown={(e) => {
            if (e.key === "Escape" && detailTake) {
              e.stopPropagation();
              closeDetail();
            }
          }}
        >
          <div
            className="takes-row"
            ref={rowRef}
            onClickCapture={(e) => {
              if (!justDragged.current) return;
              e.stopPropagation();
              e.preventDefault();
            }}
          >
            {detailTake && renderCard(detailTake)}

            {!detailTake && liveCardShown && (
              <LiveGenerationTakeCard
                project={project}
                selected={showingLiveStage}
                onClick={() => setLiveStageFocused(true)}
              />
            )}

            {!detailTake && orderedStacks.map(renderStack)}

            {!takesNewestFirst.length && !runOnThisPart && (
              <div className="take-card placeholder">
                <div className="take-card-top">
                  <span className="version-badge">1</span>
                  <span className="take-name">{t("Next generation")}</span>
                </div>
                <div className="take-meta">{difficultyName} · {t(selectedPreset.name)} · {t("-- notes")}</div>
              </div>
            )}
          </div>
          {detailTake && (
            <DifficultyPanel
              key={detailTake.id}
              take={detailTake}
              compared={comparedTakes}
              ratingOf={ratingOf}
              tiers={importedSong?.meta?.partTiers}
              duration={Math.max(fallbackDuration, detailTake.meta?.durationSec || 0)}
              highwayRef={highwayRef}
              showing={!showingDemucs}
              onClose={closeDetail}
            />
          )}
        </div>

        <div className={"deck-pane" + (showingDemucs ? " active" : "")} aria-hidden={!showingDemucs}>
          <DemucsPanel project={project} showing={showingDemucs} />
        </div>
      </div>
    </section>
  );
}
