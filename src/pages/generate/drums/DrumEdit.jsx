import { useEffect, useMemo, useState } from "react";
import { DRUM_COLORS, KICK_COLOR } from "../../../data/notePalette.js";
import { I } from "../../../icons.jsx";
import { msg, t, tn } from "../../../i18n/index.js";
import { barNumberLabel } from "../edit/editRegions.js";
import EditOverview from "../edit/EditOverview.jsx";
import { RegenTab } from "../edit/EditInspector.jsx";
import EditHelp from "../edit/EditHelp.jsx";
import { loopMarkIndexAt } from "../edit/rollFrame.js";
import { MIN_COMPARE_CHARTS } from "../useGenerateProject.js";
import WorkTabs from "../WorkTabs.jsx";
import DrumRoll from "./DrumRoll.jsx";
import { ClapControl, EditToolbar, HelpButton, RailSegments, useHighwayClock } from "../edit/editFrame.jsx";

// The drums editor's tabs: Edit (change single hits) and, when the drums
// model can redo bars, Inpaint (pick bars, make new takes of them) — the same
// rail the guitar editor's Inpaint uses.

// The roll's hits in the song map's shape: each hit a note on its pad, the
// kick as the "open" bar, in the drum colors.
function overviewDoc(ed) {
  if (!ed.doc) return null;
  return {
    notes: ed.hits.map((hit) => (hit.lane === "kick"
      ? { tick: hit.tick, lanes: [], open: true }
      : { tick: hit.tick, lanes: [hit.lane], open: false })),
    redos: ed.doc.redos || [],
    tempoMap: ed.doc.tempoMap,
    durationSec: ed.take?.meta?.durationSec || 0,
  };
}

// `phrasesFrom`: see DrumRoll.
export function DrumEditTimeline({ project, ed, highwayRef, active, phrasesFrom = "" }) {
  const clock = useHighwayClock(highwayRef, active);

  const doc = useMemo(() => overviewDoc(ed), [ed.doc, ed.hits, ed.take]); // eslint-disable-line react-hooks/exhaustive-deps
  const playheadTick = ed.doc ? ed.doc.tempoMap.secondsToTick(clock.time) : 0;
  const mapColors = useMemo(() => [...DRUM_COLORS, KICK_COLOR], []);

  return (
    <section className="edit-timeline drum-edit-timeline" data-keeps-sheets>
      <EditToolbar
        playing={clock.playing}
        onPlay={ed.togglePlay}
        playDisabled={!ed.doc}
        loop={{
          on: ed.loopOn,
          onClick: ed.toggleLoop,
          disabled: !ed.canLoop,
          title: ed.tab === "regen"
            ? (ed.canLoop ? t("Loop the area the playhead is in (L)") : t("Select something to loop"))
            : ed.loopMarks.length ? t("Loop the marked bars (L)") : ed.selectedHits.length ? t("Loop the bars you picked (L)") : t("Loop the section the playhead is in (L)"),
          label: t("Loop"),
        }}
        afterLoop={<ClapControl clap={ed.clap} />}
        time={clock.time}
        duration={clock.duration || ed.take?.meta?.durationSec}
        map={doc ? (
          <EditOverview
            doc={doc}
            bars={ed.bars}
            sections={ed.sections}
            regions={ed.tab === "regen" ? ed.regions : []}
            pending={ed.pending}
            loops={ed.loops}
            activeLoop={loopMarkIndexAt(ed.loops, playheadTick)}
            view={ed.view}
            playheadTick={playheadTick}
            endTick={ed.songEndTick}
            onScrub={ed.scrub}
            onSection={ed.pickSection}
            laneColors={mapColors}
            openColor={KICK_COLOR}
          />
        ) : (
          <div className="song-map drum-map-empty" aria-hidden="true" />
        )}
        grid={{ value: ed.snap, onChange: ed.setSnap, resolution: ed.doc?.resolution || 192, title: t("New and moved hits snap to this grid"), disabled: ed.tab === "regen" }}
        zoom={{
          out: () => ed.rollApiRef.current?.zoom(0.8),
          in: () => ed.rollApiRef.current?.zoom(1.25),
          disabled: !ed.doc,
          outTitle: t("Zoom out (−)"),
          inTitle: t("Zoom in (+)"),
        }}
        history={{ undo: ed.undo, redo: ed.redo, canUndo: ed.canUndo, canRedo: ed.canRedo }}
      >
        {ed.canInpaint && (
          <button
            className={"deck-compare-btn" + (ed.comparing ? " active" : "")}
            onClick={ed.toggleCompare}
            disabled={!ed.comparing && ed.compareMarks.length < MIN_COMPARE_CHARTS}
            title={
              ed.comparing
                ? t("Back to single preview")
                : ed.compareMarks.length < MIN_COMPARE_CHARTS
                  ? t("Check at least two takes to compare")
                  : undefined
            }
          >
            {ed.comparing ? <><I.close /> {t("Comparing")}</> : t("Compare ({count})", { count: ed.compareMarks.length })}
          </button>
        )}
      </EditToolbar>

      <div className="edit-roll drum-edit-roll">
        <DrumRoll project={project} ed={ed} highwayRef={highwayRef} active={active} phrasesFrom={phrasesFrom} />
      </div>
    </section>
  );
}

function DrumHelp() {
  const Kbd = ({ children }) => <kbd className="edit-kbd">{children}</kbd>;
  return (
    <div className="edit-menu edit-help">
      <div className="insp-eyebrow">{t("MOUSE")}</div>
      <dl className="insp-keys">
        <dt>{t("Click a section")}</dt><dd>{t("Jump to it")}</dd>
        <dt>{t("Click or drag the timeline")}</dt><dd>{t("Move the playhead")}</dd>
        <dt>{t("Drag the ruler")}</dt><dd>{t("Mark bars to loop")}</dd>
        <dt>{t("Right-drag the ruler")}</dt><dd>{t("Unmark bars")}</dd>
        <dt>{t("Click empty space")}</dt><dd>{t("Add a hit, or clear the selection")}</dd>
        <dt><Kbd>Alt</Kbd> + {t("click")}</dt><dd>{t("Add the other kind")}</dd>
        <dt>{t("Click the kick row")}</dt><dd>{t("Add, pick or move a kick")}</dd>
        <dt>{t("Drag")}</dt><dd>{t("Select hits")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("click")}</dt><dd>{t("Add to the selection")}</dd>
        <dt>{t("Click a hit")}</dt><dd>{t("Pick it, or unpick it")}</dd>
        <dt>{t("Drag a hit")}</dt><dd>{t("Move it")}</dd>
        <dt>{t("Double-click a hit")}</dt><dd>{t("Tom or cymbal, 1x or 2x kick")}</dd>
        <dt>{t("Drag a strip")}</dt><dd>{t("Star power, fill, roll, swell or solo")}</dd>
        <dt>{t("Right-click")}</dt><dd>{t("Delete")}</dd>
        <dt>{t("Wheel")}</dt><dd>{t("Scroll the roll")}</dd>
        <dt><Kbd>Ctrl</Kbd> + {t("wheel")}</dt><dd>{t("Zoom")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("HIGHWAY")}</div>
      <dl className="insp-keys">
        <dt>{t("Click")}</dt><dd>{t("Add a hit, or clear the selection")}</dd>
        <dt><Kbd>Alt</Kbd> + {t("click")}</dt><dd>{t("Add the other kind")}</dd>
        <dt>{t("Click beside the highway")}</dt><dd>{t("Add or pick a kick")}</dd>
        <dt><Kbd>Ctrl</Kbd> + {t("click")}</dt><dd>{t("Add or pick a kick")}</dd>
        <dt>{t("Click a hit")}</dt><dd>{t("Pick it, or unpick it")}</dd>
        <dt>{t("Drag a hit")}</dt><dd>{t("Move it")}</dd>
        <dt>{t("Right-click a hit")}</dt><dd>{t("Delete")}</dd>
        <dt>{t("Wheel")}</dt><dd>{t("Step through the song")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("KEYS")}</div>
      <dl className="insp-keys">
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("Play / pause")}</dd>
        <dt><Kbd>[</Kbd> <Kbd>]</Kbd></dt><dd>{t("Previous / next section")}</dd>
        <dt><Kbd>L</Kbd></dt><dd>{t("Loop")}</dd>
        <dt><Kbd>M</Kbd></dt><dd>{t("Clap on every note. A slowed song over 15 minutes or 32 MB claps only with a stem picked.")}</dd>
        <dt><Kbd>C</Kbd> <Kbd>K</Kbd></dt><dd>{t("Tom or cymbal, 1x or 2x kick: the picked hits, or new ones")}</dd>
        <dt><Kbd>N</Kbd> <Kbd>G</Kbd> <Kbd>A</Kbd></dt><dd>{t("Normal, ghost note, accent")}</dd>
        <dt><Kbd>S</Kbd> <Kbd>F</Kbd> <Kbd>R</Kbd> <Kbd>W</Kbd></dt><dd>{t("Star power, fill, roll, swell")}</dd>
        <dt><Kbd>Q</Kbd></dt><dd>{t("Snap to the grid")}</dd>
        <dt><Kbd>←</Kbd> <Kbd>→</Kbd></dt><dd>{t("Move the selection one grid step")}</dd>
        <dt><Kbd>↑</Kbd> <Kbd>↓</Kbd></dt><dd>{t("Move the selection across the lanes")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>A</Kbd> <Kbd>C</Kbd> <Kbd>X</Kbd> <Kbd>V</Kbd></dt><dd>{t("Select all, copy, cut, paste")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>D</Kbd></dt><dd>{t("Duplicate the selection after itself")}</dd>
        <dt>{t("Pasting")}</dt><dd>{t("The copy follows the pointer: click the roll to put it down, Enter puts it at the ghost, Esc or right-click lets go")}</dd>
        <dt><Kbd>{t("Del")}</Kbd></dt><dd>{t("Delete hits")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>Z</Kbd></dt><dd>{t("Undo")}</dd>
        <dt><Kbd>Esc</Kbd></dt><dd>{t("Clear the selection")}</dd>
      </dl>
      <p className="edit-help-note">{t("The final chart takes star power, solos, fills, rolls and swells from the Expert slot's take, or the hardest filled one.")}</p>
    </div>
  );
}

// Small marks for the drum tools: a roll and a swell.
function RollMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4.5v7M6.5 3.5v9M10 3.5v9M13 4.5v7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
function SwellMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 7.2 14.5 3.5v9L1.5 8.8Z" fill="currentColor" />
    </svg>
  );
}

const TOOLS = [
  { id: "starPower", label: msg("Star power"), key: "S", icon: I.starOutline, tone: "sp" },
  { id: "fills", label: msg("Drum fill"), key: "F", icon: I.bolt, tone: "fill" },
  { id: "rolls", label: msg("Roll"), key: "R", icon: RollMark, tone: "roll" },
  { id: "swells", label: msg("Swell"), key: "W", icon: SwellMark, tone: "swell" },
  { id: "solo", label: msg("Solo"), icon: I.spark, tone: "solo" },
  { id: "quantize", label: msg("Snap to grid"), key: "Q", icon: I.grid },
];

const TOOL_TIPS = {
  starPower: msg("Star power over these hits"),
  fills: msg("A drum fill over these hits"),
  rolls: msg("A roll over these hits, on one pad"),
  swells: msg("A swell over these hits, across two pads"),
  solo: msg("A solo over these hits"),
  quantize: msg("Move these hits onto the grid"),
};

// A pad hit's volume, one of three: the segments of the rail's Volume control.
const DYNAMIC_SEGMENTS = [
  { id: "normal", label: msg("Normal"), key: "N" },
  { id: "ghost", label: msg("Ghost"), key: "G" },
  { id: "accent", label: msg("Accent"), key: "A" },
];
const DYNAMIC_TIPS = {
  normal: msg("Make the pad hits normal"),
  ghost: msg("Make the pad hits ghost notes, played softly"),
  accent: msg("Make the pad hits accents, played hard"),
};

// The rail: on Inpaint, the guitar editor's Inpaint rail (bar picks, Tries,
// live progress, the Inpainted history and Compare) with no style knobs — the
// drums model reads none; on Edit, the drum tools card.
export function DrumEditRail({ project, ed }) {
  const { statusMsg, busyAction } = project;
  const [toast, setToast] = useState("");
  useEffect(() => {
    setToast(statusMsg || "");
    if (!statusMsg) return undefined;
    const timer = setTimeout(() => setToast(""), 4000);
    return () => clearTimeout(timer);
  }, [statusMsg]);
  return (
    <aside className="console-rail edit-inspector drum-edit-rail">
      <WorkTabs project={project} part="drums" />
      {ed.fiveLaneDrums && (
        <div className="drum-five-lane">
          <span>{t("5-lane drums · shown as 4-lane Pro")}</span>
          <button type="button" className="field-link" onClick={() => ed.convertToPro()}>
            {t("Convert to 4-lane Pro")}
          </button>
        </div>
      )}
      {ed.tab === "regen" ? (
        <RegenTab
          doc={ed.doc}
          bars={ed.bars}
          regions={ed.regions}
          sections={ed.sections}
          pending={ed.pending}
          blockedReason={ed.inpaintBlockedReason}
          modelsLoading={Boolean(project.modelsLoading)}
          fillModels={ed.inpaintModels}
          fillModelId={ed.inpaintGeneratorId}
          onFillModel={ed.setInpaintGeneratorId}
          styleKnobs={[]}
          knobs={{}}
          tries={ed.tries}
          onTries={ed.setTries}
          onAllAuto={() => {}}
          onKnob={() => {}}
          onRedo={ed.redoSelection}
          onRemoveArea={ed.removeArea}
          onClearAreas={() => ed.setRegions([])}
          onCancelRedo={ed.cancelRedo}
          onFocusRedo={ed.focusRedo}
          onFocusRegion={(region) => ed.focusTick(region.startTick)}
          onPickRedo={ed.pickRedoTake}
          confirm={ed.confirm}
          onConfirm={ed.confirmOverwrite}
          onCancelConfirm={ed.cancelOverwrite}
          compareMarks={ed.compareMarks}
          onMark={ed.toggleCompareMark}
          help={(
            <HelpButton open={ed.helpOpen} onToggle={() => ed.setHelpOpen((v) => !v)}>
              <EditHelp tab="regen" canInpaint={ed.canInpaint} />
            </HelpButton>
          )}
        />
      ) : (
        <DrumEditCard ed={ed} />
      )}
      {toast && busyAction !== "generating" && <div className="rail-toast">{toast}</div>}
    </aside>
  );
}

// The Edit tab's one card: its head names what it acts on, the picked hits or,
// with nothing picked, the hits a click adds. Pads and Kick show and set the
// picked hits' kind (none lit when they differ, off when no picked hit is on
// that row), or with nothing picked what a click adds. The tools under them
// need a selection.
function DrumEditCard({ ed }) {
  const count = ed.selectedHits.length;
  const span = count
    ? barNumberLabel(ed.bars, {
      startTick: ed.selectedHits[0].tick,
      endTick: ed.selectedHits[count - 1].tick + 1,
    })
    : "";
  const volume = DYNAMIC_SEGMENTS.find((segment) => ed.toolState(segment.id).on)?.id || null;
  const padsPicked = ed.toolState("normal").ok;
  const pads = ed.kindState("pads");
  const kick = ed.kindState("kick");

  return (
    <section className="insp-card">
        <div className={"insp-target" + (count ? "" : " empty is-new")}>
          <div className="insp-target-row">
            <span>{count ? tn(count, "{count} hit", "{count} hits") : t("New hits")}</span>
            <span className="insp-target-meta">{count ? span : ""}</span>
          </div>
          <HelpButton open={ed.helpOpen} onToggle={() => ed.setHelpOpen((v) => !v)}>
            <DrumHelp />
          </HelpButton>
        </div>
        <RailSegments
          label={t("Pads")}
          items={[
            { id: "tom", label: t("Tom"), title: count ? t("Yellow, blue and green hits as toms (C)") : t("Add toms on yellow, blue and green (Alt+click adds a cymbal)") },
            { id: "cymbal", label: t("Cymbal"), title: count ? t("Yellow, blue and green hits as cymbals (C)") : t("Add cymbals on yellow, blue and green (Alt+click adds a tom)") },
          ]}
          value={pads.value}
          disabled={!ed.editable || !pads.ok}
          onPick={(id) => ed.setKind("pads", id)}
        />
        <RailSegments
          label={t("Kick")}
          items={[
            { id: "single", label: "1x", title: count ? t("Kicks as single kicks (K)") : t("Add single kicks (Alt+click adds a 2x kick)") },
            { id: "double", label: "2x", title: count ? t("Kicks as 2x kicks (K)") : t("Add 2x kicks (Alt+click adds a single)") },
          ]}
          value={kick.value}
          disabled={!ed.editable || !kick.ok}
          onPick={(id) => ed.setKind("kick", id)}
        />
        <div className="insp-note-grid">
          {TOOLS.map((tool) => {
            const Icon = tool.icon;
            const state = ed.toolState(tool.id);
            const on = tool.id !== "quantize" && state.ok && state.on;
            return (
              <button
                key={tool.id}
                data-tone={tool.tone}
                className={on ? "is-on" : ""}
                aria-pressed={tool.id === "quantize" ? undefined : on}
                disabled={!ed.editable || !state.ok}
                onClick={() => ed.tool(tool.id)}
                title={`${t(TOOL_TIPS[tool.id])}${tool.key ? ` (${tool.key})` : ""}`}
              >
                <Icon /> {t(tool.label)}
              </button>
            );
          })}
          <div className="insp-clip-row">
            <button
              onClick={() => ed.copy()}
              disabled={!ed.editable || !count}
              title={t("Copy selection (Ctrl+C)")}
            >
              <I.copy /> {t("Copy")}
            </button>
            <button
              className={ed.pasting ? "is-placing" : ed.clipCount ? "is-ready" : ""}
              onClick={() => ed.paste()}
              disabled={!ed.editable || !ed.clipCount}
              aria-pressed={ed.pasting}
              title={ed.pasting ? t("Put the copy down at the ghost (Enter)") : t("Pick up the copy to place on the roll (Ctrl+V)")}
            >
              <I.paste /> {t("Paste")}
            </button>
            <button
              onClick={() => ed.duplicate()}
              disabled={!ed.editable || !count}
              title={t("Duplicate after selection (Ctrl+D)")}
            >
              <I.duplicate /> {t("Duplicate")}
            </button>
          </div>
          {(ed.pasting || ed.clipNotice || ed.clipCount > 0) && (
            <p className={"insp-clip-hint" + (ed.pasting ? " is-placing" : "")} role="status">
              {ed.pasting
                ? t("Click the roll to place · Enter at the ghost · Esc cancels")
                : ed.clipNotice || tn(ed.clipCount, "{count} hit copied", "{count} hits copied")}
            </p>
          )}
          <button
            className="insp-note-delete"
            data-tone="danger"
            disabled={!ed.editable || !count}
            onClick={() => ed.tool("delete")}
            title={t("Delete (Del)")}
          >
            <I.trash /> {t("Delete")}
          </button>
        </div>
        <RailSegments
          label={t("Volume")}
          items={DYNAMIC_SEGMENTS.map((segment) => ({
            id: segment.id,
            label: t(segment.label),
            title: `${t(DYNAMIC_TIPS[segment.id])} (${segment.key})`,
          }))}
          value={volume}
          disabled={!ed.editable || !padsPicked}
          onPick={(id) => ed.tool(id)}
        />
      </section>
  );
}
