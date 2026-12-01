import { useEffect, useState } from "react";
import { I } from "../../../icons.jsx";
import StyleFader, { KNOB_COLORS } from "../StyleFader.jsx";
import WorkTabs from "../WorkTabs.jsx";
import { barNumberLabel, inpaintRuns, redoLabel, regionsCover, tryName } from "./editRegions.js";
import EditHelp from "./EditHelp.jsx";
import { TRIES_OPTIONS } from "./useEditWorkspace.js";
import { formatDate, msg, t, tn } from "../../../i18n/index.js";
import { HelpButton, RailSegments } from "./editFrame.jsx";
import { fmtTime } from "../useGenerateProject.js";

// The right rail on the Inpaint (pick bars, make new takes of them) and
// Edit (change single notes) tabs. The tab also sets what the piano roll
// does. Inside a tab the layout never changes. On Inpaint, pressing a button
// with nothing to act on shakes the selection box; on Edit, tools that can't
// apply to the selection are dimmed. A running regenerate shows its progress
// in place of its button.

const triesInfo = () => t("Each area gets this many tries. Inpaint keeps the one that fits best, and you can flip through the rest. More tries take longer.");

const NOTE_ACTIONS = [
  { id: "starPower", label: msg("Star power"), key: "S", icon: I.starOutline, tone: "sp", toggles: true },
  { id: "solo", label: msg("Solo"), icon: I.spark, tone: "solo", toggles: true },
  { id: "quantize", label: msg("Snap to grid"), key: "Q", icon: I.grid },
  { id: "split", label: msg("Split chord"), icon: I.cut },
];

const NOTE_TIPS = {
  starPower: msg("Star power over these notes, or take it off"),
  solo: msg("A solo over these notes, or take it off"),
  quantize: msg("Move these notes onto the grid"),
  split: msg("Spread the chords out into single notes"),
};

// How a note plays: picked, held down to strum; a HOPO, hammered on or pulled
// off; a tap, played without strumming even after a strum.
const NOTE_TYPES = [
  { id: "strum", label: msg("Strum"), key: "N", tip: msg("Strummed") },
  { id: "hopo", label: msg("HOPO"), key: "H", tip: msg("Hammer-on or pull-off, no strum") },
  { id: "tap", label: msg("Tap"), key: "T", tip: msg("Tapped, no strum even after a strum") },
];

const RANGE_NAMES = { starPower: msg("Star power"), solo: msg("Solo") };

// When a press of Inpaint ran: the time today, else the date and time.
function runTime(at) {
  if (!at) return t("Earlier");
  const date = new Date(at);
  const time = formatDate(date, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${formatDate(date, { month: "short", day: "numeric" })}, ${time}`;
}

export default function EditInspector({ project, ws, part = "guitar" }) {
  const { statusMsg, busyAction } = project;
  // statusMsg stays put on the Generate rail; here it clears itself.
  const [toast, setToast] = useState("");
  useEffect(() => {
    setToast(statusMsg || "");
    if (!statusMsg) return undefined;
    const timer = setTimeout(() => setToast(""), 4000);
    return () => clearTimeout(timer);
  }, [statusMsg]);
  // The mouse-and-keys ?, at the head of the tab's first card.
  const help = (
    <HelpButton open={ws.helpOpen} onToggle={() => ws.setHelpOpen((v) => !v)}>
      <EditHelp tab={ws.tab} canInpaint={ws.canInpaint} part={part} />
    </HelpButton>
  );
  return (
    <aside className="console-rail edit-inspector">
      <WorkTabs project={project} part={part} />
      {ws.tab === "regen" ? (
        <RegenTab
          doc={ws.doc}
          bars={ws.bars}
          regions={ws.regions}
          sections={ws.sections}
          pending={ws.pending}
          blockedReason={ws.regenBlockedReason}
          modelsLoading={Boolean(project.modelsLoading)}
          fillModels={ws.fillModels}
          fillModelId={ws.fillModelId}
          onFillModel={ws.setFillModelId}
          styleKnobs={ws.styleKnobs}
          knobs={ws.knobs}
          tries={ws.tries}
          onTries={ws.setTries}
          onAllAuto={ws.setAllKnobsAuto}
          canPickMostAlike={ws.canPickMostAlike}
          onPickMostAlike={ws.pickMostAlike}
          confirm={ws.confirm}
          onConfirm={ws.confirmOverwrite}
          onCancelConfirm={ws.cancelOverwrite}
          onKnob={ws.setKnob}
          onRedo={ws.redoSelection}
          onRemoveArea={ws.removeArea}
          onClearAreas={() => ws.setRegions([])}
          onCancelRedo={ws.cancelRedo}
          onFocusRedo={ws.focusRedo}
          onFocusRegion={(region) => ws.focusTick(region.startTick)}
          onPickRedo={ws.pickRedoTake}
          compareMarks={ws.compareMarks}
          onMark={ws.toggleCompareMark}
          help={help}
        />
      ) : (
        <NotesTab ws={ws} help={help} />
      )}
      {toast && busyAction !== "generating" && <div className="rail-toast">{toast}</div>}
    </aside>
  );
}

// Asks before a regenerate or a take switch writes over notes changed by
// hand. It covers Tries, Style and the Inpaint button, so nothing moves.
function OverwriteConfirm({ confirm, bars, onConfirm, onCancel }) {
  const where = confirm.regions.map((region) => barNumberLabel(bars, region).toLowerCase()).join(", ");
  return (
    <div className="insp-confirm" role="alertdialog" aria-labelledby="insp-confirm-title" aria-describedby="insp-confirm-body">
      <b id="insp-confirm-title">{t("Replace your edits?")}</b>
      <p id="insp-confirm-body">{t("You changed notes in {where}.", { where })}</p>
      <div className="insp-confirm-actions">
        <button className="settings-secondary" onClick={onCancel} title="Esc">{t("Cancel")}</button>
        <button className="btn-primary" onClick={onConfirm} title="Enter" autoFocus>
          {confirm.kind === "take" ? t("Switch take") : <><I.spark /> Inpaint</>}
        </button>
      </div>
    </div>
  );
}

// The Inpaint model, in the same plate the Generate tab uses for its model.
function FillModelPlate({ models, value, onChange, disabled, loading }) {
  const selected = models.find((model) => model.generatorId === value);
  const name = loading ? t("Checking models…") : (selected?.label || models[0]?.label || "");
  return (
    <div className="model-plate">
      <div className="model-plate-top">
        {!loading && models.length > 1 ? (
          <label className="model-plate-picker">
            <select
              className="model-plate-name"
              value={value}
              onChange={(e) => onChange(e.target.value)}
              disabled={disabled}
              aria-label={t("Inpaint model")}
            >
              {models.map((model) => (
                <option key={model.generatorId} value={model.generatorId}>{model.label}</option>
              ))}
            </select>
            <I.chev />
          </label>
        ) : (
          <div className="model-plate-name">{name}</div>
        )}
      </div>
      {!loading && selected && !selected.ready && <div className="model-plate-warning">{selected.message}</div>}
    </div>
  );
}

function useNudge() {
  const [nudge, setNudge] = useState(0);
  const needs = (ready, run) => () => (ready ? run() : setNudge((n) => n + 1));
  return [nudge, needs];
}

// The Inpaint tab's rail, shared by every part that can redo bars (guitar,
// bass, drums): bar selection, tries, live progress, the overwrite confirm,
// the Inpainted history with Original / Try chips and Compare marks. A part
// whose model has no style knobs (drums) passes `styleKnobs: []` and the Style
// section hides; a part with nothing to match alike leaves out
// `onPickMostAlike` and the "Pick the closest" button hides.
export function RegenTab({
  doc,
  bars,
  regions,
  sections,
  pending,
  blockedReason,
  modelsLoading,
  fillModels,
  fillModelId,
  onFillModel,
  styleKnobs,
  knobs,
  tries,
  onTries,
  triesOptions = TRIES_OPTIONS,
  onAllAuto,
  canPickMostAlike,
  onPickMostAlike,
  confirm,
  onConfirm,
  onCancelConfirm,
  onKnob,
  onRedo,
  onRemoveArea,
  onClearAreas,
  onCancelRedo,
  onFocusRedo,
  onFocusRegion,
  onPickRedo,
  compareMarks,
  onMark,
  help,
}) {
  const tempo = doc?.tempoMap;
  const redos = doc?.redos || [];
  const knobList = styleKnobs || [];
  const hasSelection = regions.length > 0;
  const allAuto = knobList.every((knob) => (knobs[knob.id] ?? "auto") === "auto");
  const busy = Boolean(pending);
  const [nudge, needsSelection] = useNudge();
  const timeSpan = (region) => `${fmtTime(tempo?.tickToSeconds(region.startTick))}–${fmtTime(tempo?.tickToSeconds(region.endTick))}`;
  const percent = pending?.total ? Math.round((100 * pending.done) / pending.total) : 0;
  const downloadShare = pending?.download?.total ? Math.min(1, pending.download.loaded / pending.download.total) : 0;
  const pendingShare = pending?.download ? downloadShare : pending?.total ? pending.done / pending.total : 0;
  const pendingText = !pending ? ""
    : pending.download ? t("Downloading Inpaint · {percent}%", { percent: Math.round(downloadShare * 100) })
      : pending.separating ? t("Separating stems")
        : !pending.done ? t("Loading the song")
          : pending.tries > 1 ? t("Try {number} of {total} · {percent}%", { number: pending.try + 1, total: pending.tries, percent }) : `${percent}%`;

  return (
    <>
      <section className="insp-card">
        <div
          key={nudge}
          className={"insp-target" + (hasSelection ? "" : " empty") + (nudge ? " nudge" : "")}
          title={hasSelection ? undefined : t("Drag across the roll or click a section")}
        >
          {/* Extra chips scroll sideways instead of wrapping, so the box
              keeps its size. */}
          {hasSelection ? (
            <div className="insp-target-row insp-spots">
              {regions.map((region) => (
                <span className="insp-spot" key={region.startTick}>
                  <button onClick={() => onFocusRegion(region)} title={t("Show it · {time}", { time: timeSpan(region) })}>
                    {redoLabel(bars, [region], sections)}
                  </button>
                  <button className="insp-spot-x" onClick={() => onRemoveArea(region)} title={t("Remove")} aria-label={t("Remove")}>
                    <I.close />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <div className="insp-target-row"><span>{t("Nothing selected")}</span></div>
          )}
          <button className="insp-link" onClick={onClearAreas} disabled={!hasSelection}>{t("Clear")}</button>
          {help}
        </div>
      </section>

      {/* Settings, then the big button, as on the Generate tab. */}
      <section className="insp-card insp-settings insp-regen-card">
        {confirm && <OverwriteConfirm confirm={confirm} bars={bars} onConfirm={onConfirm} onCancel={onCancelConfirm} />}
        {fillModels.length > 0 && <FillModelPlate models={fillModels} value={fillModelId} onChange={onFillModel} disabled={busy || modelsLoading} loading={modelsLoading} />}
        <div className="variant-field generation-field">
          <div className="field-line">
            <label>
              {t("Tries")}
              <i className="help-dot" title={triesInfo()} aria-label={triesInfo()} role="img">?</i>
            </label>
          </div>
          <div className="preset-grid tries-grid" role="radiogroup" aria-label={t("Tries")}>
            {triesOptions.map((n) => (
              <button
                key={n}
                className={tries === n ? "active" : ""}
                onClick={() => onTries(n)}
                disabled={busy}
                role="radio"
                aria-checked={tries === n}
              >
                <b>{n}</b>
              </button>
            ))}
          </div>
        </div>
        {knobList.length > 0 && (
        <div className="variant-field generation-field style-field">
          <div className="field-line">
            <label>{t("Style")}</label>
            <button type="button" className="field-link" onClick={onAllAuto} disabled={busy || allAuto}>
              {t("All auto")}
            </button>
          </div>
          <div className="style-faders" style={{ "--knob-count": knobList.length }}>
            {knobList.map((knob, index) => (
              <StyleFader
                key={knob.id}
                knob={knob}
                color={KNOB_COLORS[index % KNOB_COLORS.length]}
                raw={knobs[knob.id] ?? "auto"}
                disabled={busy}
                onChange={(value) => onKnob(knob.id, value)}
              />
            ))}
          </div>
        </div>
        )}
        <div className="generation-actions">
          {pending ? (
            <div className="insp-running">
              <div className="insp-progress" style={{ "--p": pendingShare }}>
                <span />
              </div>
              <div className="insp-running-row">
                <span>{pendingText}</span>
                <button className="insp-link" onClick={onCancelRedo}>{t("Cancel")}</button>
              </div>
            </div>
          ) : (
            <div className="insp-redo-buttons">
              <button
                className="gen-cta insp-redo"
                onClick={needsSelection(hasSelection, onRedo)}
                disabled={Boolean(blockedReason)}
                title={blockedReason || t("Inpaint (R)")}
              >
                <I.spark /> Inpaint
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="insp-card insp-history">
        <div className="insp-eyebrow">
          {t("Inpainted")}
          {onPickMostAlike && (
          <button
            type="button"
            className="field-link insp-alike"
            onClick={onPickMostAlike}
            disabled={!canPickMostAlike}
            title={t("Switch repeated sections (Verse 1, Verse 2) to the tries that look most alike")}
          >
            {t("Pick the closest")}
          </button>
          )}
        </div>
        {redos.length ? (
          // A timeline, newest press of Inpaint first: each group lists the
          // areas that press wrote and its tries of them, numbered from 1.
          <ol className="insp-runs">
            {inpaintRuns(doc).map(({ run, number, rows }) => (
              <li key={run.id}>
                <div className="insp-run-head">
                  Inpaint <b>{number}</b>
                  <time>{runTime(run.at)}</time>
                </div>
                <ul>
                  {rows.map(({ redo, indices }) => (
                    <li key={redo.id} className={regionsCover(regions, redo.region) ? "on" : ""}>
                      <button className="insp-history-name" onClick={() => onFocusRedo(redo)} title={t("Select it")}>
                        <b>{redo.label}</b>
                        <span>{timeSpan(redo.region)}</span>
                      </button>
                      {/* One chip per version, like the take cards: click plays it in
                          the take, the box marks it for Compare. */}
                      <div className="insp-versions">
                        {[-1, ...indices].map((index, at) => {
                          const mark = `${redo.id}:${index}`;
                          const marked = compareMarks.includes(mark);
                          const name = index < 0 ? t("Original") : t("Try {number}", { number: at });
                          const runPick = redo.runPicks?.[run.id];
                          const ourPick = index >= 0 && index === runPick?.index;
                          return (
                            <div
                              key={index}
                              className={"insp-version" + (redo.active === index ? " active" : "") + (marked ? " in-compare" : "")}
                            >
                              <button
                                onClick={(e) => (e.shiftKey ? onMark(redo, index) : onPickRedo(redo, index))}
                                disabled={busy}
                                title={ourPick ? (runPick.matchedWith ? t("Our pick: most like {section}", { section: runPick.matchedWith }) : t("Our pick")) : t("Use {try}", { try: name.toLowerCase() })}
                              >
                                {index < 0 ? t("Original") : at}
                                {ourPick && <I.star />}
                              </button>
                              <label className="take-check" title={t("Mark for compare")}>
                                <input
                                  type="checkbox"
                                  checked={marked}
                                  onChange={() => onMark(redo, index)}
                                  aria-label={t("Compare {take}", { take: `${redo.label} ${tryName(doc, redo, index)}` })}
                                />
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        ) : (
          <p className="insp-sub">{t("Nothing inpainted yet.")}</p>
        )}
      </section>
    </>
  );
}

// One card for the Edit tab: its head names what it acts on, the picked
// notes or, with nothing picked, the notes a click adds. Type shows and sets
// the picked notes' type (none lit when they differ), or with nothing picked
// the type new notes get. The tools under it need a selection.
function NotesTab({ ws, help }) {
  const notes = ws.selectedNotes;
  const ranges = ws.selectedRanges;
  const editable = Boolean(ws.doc);
  const ticks = [...notes.map((note) => note.tick), ...ranges.flatMap((range) => [range.startTick, range.endTick - 1])];
  const span = ticks.length
    ? barNumberLabel(ws.bars, { startTick: Math.min(...ticks), endTick: Math.max(...ticks) + 1 })
    : "";
  const label = notes.length ? tn(notes.length, "{count} note", "{count} notes")
    : ranges.length === 1 ? t(RANGE_NAMES[ranges[0].kind])
      : ranges.length ? tn(ranges.length, "{count} block", "{count} blocks")
        : t("New notes");
  const type = notes.length
    ? NOTE_TYPES.find((item) => ws.noteToolState(item.id).on)?.id || null
    : ranges.length ? null : ws.newType;

  return (
    <section className="insp-card">
      <div className={"insp-target" + (ticks.length ? "" : " empty is-new")}>
        <div className="insp-target-row">
          <span>{label}</span>
          <span className="insp-target-meta">{span}</span>
        </div>
        {help}
      </div>
      <RailSegments
        label={t("Type")}
        items={NOTE_TYPES.map((item) => ({ id: item.id, label: t(item.label), title: `${t(item.tip)} (${item.key})` }))}
        value={type}
        disabled={!editable || (!notes.length && ranges.length > 0)}
        onPick={(id) => ws.noteAction(id)}
      />
      <div className="insp-note-grid">
        {NOTE_ACTIONS.map((action) => {
          const Icon = action.icon;
          const state = ws.noteToolState(action.id);
          const on = action.toggles && state.ok && state.on;
          return (
            <button
              key={action.id}
              data-tone={action.tone}
              className={on ? "is-on" : ""}
              aria-pressed={action.toggles ? on : undefined}
              disabled={!editable || !state.ok}
              onClick={() => ws.noteAction(action.id)}
              title={action.key ? `${t(NOTE_TIPS[action.id])} (${action.key})` : t(NOTE_TIPS[action.id])}
            >
              <Icon /> {t(action.label)}
            </button>
          );
        })}
        <div className="insp-clip-row">
          <button
            onClick={() => ws.copyNotes()}
            disabled={!editable || !notes.length}
            title={t("Copy selection (Ctrl+C)")}
          >
            <I.copy /> {t("Copy")}
          </button>
          <button
            className={ws.pasting ? "is-placing" : ws.clipCount ? "is-ready" : ""}
            onClick={() => ws.pasteNotes()}
            disabled={!editable || !ws.clipCount}
            aria-pressed={ws.pasting}
            title={ws.pasting ? t("Put the copy down at the ghost (Enter)") : t("Pick up the copy to place on the roll (Ctrl+V)")}
          >
            <I.paste /> {t("Paste")}
          </button>
          <button
            onClick={() => ws.duplicateNotes()}
            disabled={!editable || !notes.length}
            title={t("Duplicate after selection (Ctrl+D)")}
          >
            <I.duplicate /> {t("Duplicate")}
          </button>
        </div>
        {(ws.pasting || ws.clipNotice || ws.clipCount > 0) && (
          <p className={"insp-clip-hint" + (ws.pasting ? " is-placing" : "")} role="status">
            {ws.pasting
              ? t("Click the roll to place · Enter at the ghost · Esc cancels")
              : ws.clipNotice || tn(ws.clipCount, "{count} note copied", "{count} notes copied")}
          </p>
        )}
        <button
          className="insp-note-delete"
          data-tone="danger"
          disabled={!editable || !ws.noteToolState("delete").ok}
          onClick={() => ws.noteAction("delete")}
          title={t("Delete (Del)")}
        >
          <I.trash /> {t("Delete")}
        </button>
      </div>
    </section>
  );
}
