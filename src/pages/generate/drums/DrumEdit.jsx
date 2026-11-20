import { useEffect, useMemo, useState } from "react";
import { DRUM_COLORS, KICK_COLOR } from "../../../data/notePalette.js";
import { I } from "../../../icons.jsx";
import { msg, t, tn } from "../../../i18n/index.js";
import { barNumberLabel } from "../edit/editRegions.js";
import EditOverview from "../edit/EditOverview.jsx";
import { SNAP_OPTIONS } from "../edit/EditInspector.jsx";
import WorkTabs from "../WorkTabs.jsx";
import DrumRoll from "./DrumRoll.jsx";
import { fmtTime } from "../useGenerateProject.js";

// The drums Edit tab: the guitar editor's layout (toolbar and roll under the
// stage, tools in the rail) with a row for each pad and the kick, and tools
// for what drums have: cymbals, the 2x kick, star power, fills and solos.
// Drums have no Inpaint, so its tab is off.

// The roll's hits in the song map's shape: each hit a note on its pad, the
// kick as the "open" bar, in the drum colors.
function overviewDoc(ed) {
  if (!ed.doc) return null;
  return {
    notes: ed.hits.map((hit) => (hit.lane === "kick"
      ? { tick: hit.tick, lanes: [], open: true }
      : { tick: hit.tick, lanes: [hit.lane], open: false })),
    redos: [],
    tempoMap: ed.doc.tempoMap,
    durationSec: ed.take?.meta?.durationSec || 0,
  };
}

export function DrumEditTimeline({ project, ed, highwayRef, active }) {
  const [clock, setClock] = useState({ time: 0, playing: false, duration: 0 });
  // The stage's clock: the time, whether it plays, and its length.
  useEffect(() => {
    if (!active) return undefined;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      const playing = Boolean(h?.isPlaying?.());
      const duration = h?.getProgress?.()?.duration || 0;
      setClock((now) => (Math.abs(now.time - time) < 0.02 && now.playing === playing && now.duration === duration ? now : { time, playing, duration }));
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active, highwayRef]);

  const doc = useMemo(() => overviewDoc(ed), [ed.doc, ed.hits, ed.take]); // eslint-disable-line react-hooks/exhaustive-deps
  const loops = useMemo(() => (ed.loop ? [ed.loop] : []), [ed.loop]);
  const playheadTick = ed.doc ? ed.doc.tempoMap.secondsToTick(clock.time) : 0;
  const mapColors = useMemo(() => [...DRUM_COLORS, KICK_COLOR], []);

  return (
    <section className="edit-timeline drum-edit-timeline">
      <div className="edit-toolbar">
        <div className="edit-transport">
          <button className="transport-btn" onClick={ed.togglePlay} disabled={!ed.doc} title={t("Play / pause (Space)")}>
            {clock.playing ? <><I.pause aria-hidden="true" /> {t("Pause")}</> : <><I.play aria-hidden="true" /> {t("Play")}</>}
          </button>
          <button
            className={"transport-btn ghost edit-loop" + (ed.loopOn ? " on" : "")}
            onClick={ed.toggleLoop}
            disabled={!ed.canLoop}
            aria-pressed={ed.loopOn}
            title={ed.selectedHits.length ? t("Loop the bars you picked (L)") : t("Loop the section the playhead is in (L)")}
          >
            <I.loop aria-hidden="true" /> {t("Loop")}
          </button>
          <span className="transport-time">{fmtTime(clock.time)}</span>
        </div>

        <div className="edit-map">
          {doc ? (
            <EditOverview
              doc={doc}
              bars={ed.bars}
              sections={ed.sections}
              regions={[]}
              pending={null}
              loops={loops}
              activeLoop={0}
              view={ed.view}
              playheadTick={playheadTick}
              endTick={ed.songEndTick}
              onScrub={ed.scrub}
              onSection={(section) => ed.focusTick(section.startTick)}
              laneColors={mapColors}
              openColor={KICK_COLOR}
            />
          ) : (
            <div className="song-map drum-map-empty" aria-hidden="true" />
          )}
          <span className="transport-time">{fmtTime(clock.duration || ed.take?.meta?.durationSec)}</span>
        </div>

        <div className="edit-view-controls">
          <div className="edit-zoom">
            <button onClick={() => ed.rollApiRef.current?.zoom(0.8)} disabled={!ed.doc} aria-label={t("Zoom out")} title={t("Zoom out (−)")}><I.minus /></button>
            <button onClick={() => ed.rollApiRef.current?.zoom(1.25)} disabled={!ed.doc} aria-label={t("Zoom in")} title={t("Zoom in (+)")}><I.plus /></button>
          </div>
          <div className="edit-menu-wrap" onPointerDown={(e) => e.stopPropagation()}>
            <button
              className="edit-icon-btn"
              onClick={() => ed.setHelpOpen((v) => !v)}
              aria-expanded={ed.helpOpen}
              aria-label={t("Mouse and keys")}
              title={t("Mouse and keys")}
            >
              ?
            </button>
            {ed.helpOpen && <DrumHelp />}
          </div>
          <div className="edit-history">
            <button onClick={ed.undo} disabled={!ed.canUndo} title={t("Undo (Ctrl+Z)")}><I.undo aria-hidden="true" /> {t("Undo")}</button>
            <button onClick={ed.redo} disabled={!ed.canRedo} title={t("Redo (Ctrl+Shift+Z)")}><I.redo aria-hidden="true" /> {t("Redo")}</button>
          </div>
        </div>
      </div>

      <div className="edit-roll drum-edit-roll">
        <DrumRoll project={project} ed={ed} highwayRef={highwayRef} active={active} />
      </div>
    </section>
  );
}

function DrumHelp() {
  const Kbd = ({ children }) => <kbd className="edit-kbd">{children}</kbd>;
  return (
    <div className="edit-menu edit-help vedit-help">
      <div className="insp-eyebrow">{t("MOUSE")}</div>
      <dl className="insp-keys">
        <dt>{t("Click a section")}</dt><dd>{t("Jump to it")}</dd>
        <dt>{t("Click or drag the timeline")}</dt><dd>{t("Move the playhead")}</dd>
        <dt>{t("Click empty space")}</dt><dd>{t("Add a hit")}</dd>
        <dt><Kbd>Alt</Kbd> + {t("click")}</dt><dd>{t("Add the other kind")}</dd>
        <dt>{t("Drag")}</dt><dd>{t("Select hits")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("click")}</dt><dd>{t("Add to the selection")}</dd>
        <dt>{t("Drag a hit")}</dt><dd>{t("Move it")}</dd>
        <dt>{t("Double-click a hit")}</dt><dd>{t("Tom or cymbal, 1x or 2x kick")}</dd>
        <dt>{t("Drag a strip")}</dt><dd>{t("Star power, fill or solo")}</dd>
        <dt>{t("Right-click")}</dt><dd>{t("Delete")}</dd>
        <dt>{t("Wheel")}</dt><dd>{t("Scroll the roll")}</dd>
        <dt><Kbd>Ctrl</Kbd> + {t("wheel")}</dt><dd>{t("Zoom")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("HIGHWAY")}</div>
      <dl className="insp-keys">
        <dt>{t("Click")}</dt><dd>{t("Add a hit")}</dd>
        <dt><Kbd>Alt</Kbd> + {t("click")}</dt><dd>{t("Add the other kind")}</dd>
        <dt><Kbd>Ctrl</Kbd> + {t("click")}</dt><dd>{t("Add a kick")}</dd>
        <dt>{t("Click or drag a hit")}</dt><dd>{t("Pick or move it")}</dd>
        <dt>{t("Right-click a hit")}</dt><dd>{t("Delete")}</dd>
        <dt>{t("Wheel")}</dt><dd>{t("Step through the song")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("KEYS")}</div>
      <dl className="insp-keys">
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("Play / pause")}</dd>
        <dt><Kbd>[</Kbd> <Kbd>]</Kbd></dt><dd>{t("Previous / next section")}</dd>
        <dt><Kbd>L</Kbd></dt><dd>{t("Loop")}</dd>
        <dt><Kbd>C</Kbd> <Kbd>K</Kbd> <Kbd>S</Kbd> <Kbd>F</Kbd> <Kbd>Q</Kbd></dt><dd>{t("Cymbal, 2x kick, star power, fill, snap")}</dd>
        <dt><Kbd>{t("Del")}</Kbd></dt><dd>{t("Delete hits")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>Z</Kbd></dt><dd>{t("Undo")}</dd>
        <dt><Kbd>Esc</Kbd></dt><dd>{t("Clear the selection")}</dd>
      </dl>
    </div>
  );
}

// Small marks for the drum tools: a cymbal (flat hexagon) and a double kick.
function CymbalMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 8 4.5 4.5h7L14.5 8l-3 3.5h-7Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}
function KickMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="4" width="13" height="3" rx="1.5" fill="currentColor" />
      <rect x="1.5" y="9" width="13" height="3" rx="1.5" fill="currentColor" opacity=".55" />
    </svg>
  );
}

const TOOLS = [
  { id: "cymbal", label: msg("Cymbal"), key: "C", icon: CymbalMark, tone: "cymbal" },
  { id: "double", label: msg("2x kick"), key: "K", icon: KickMark, tone: "kick" },
  { id: "starPower", label: msg("Star power"), key: "S", icon: I.starOutline, tone: "sp" },
  { id: "fills", label: msg("Drum fill"), key: "F", icon: I.bolt, tone: "fill" },
  { id: "solo", label: msg("Solo"), icon: I.spark, tone: "solo" },
  { id: "quantize", label: msg("Snap to grid"), key: "Q", icon: I.grid },
];

const TOOL_TIPS = {
  cymbal: msg("Make the yellow, blue and green hits cymbals, or toms again"),
  double: msg("Make the kicks 2x kicks, or single again"),
  starPower: msg("Star power over these hits"),
  fills: msg("A drum fill over these hits"),
  solo: msg("A solo over these hits"),
  quantize: msg("Move these hits onto the grid"),
};

function useNudge() {
  const [nudge, setNudge] = useState(0);
  const needs = (ready, run) => () => (ready ? run() : setNudge((n) => n + 1));
  return [nudge, needs];
}

export function DrumEditRail({ project, ed }) {
  const [nudge, needsSelection] = useNudge();
  const count = ed.selectedHits.length;
  const span = count
    ? barNumberLabel(ed.bars, {
      startTick: ed.selectedHits[0].tick,
      endTick: ed.selectedHits[count - 1].tick + 1,
    })
    : "";

  return (
    <aside className="console-rail edit-inspector drum-edit-rail">
      <WorkTabs project={project} part="drums" />
      <section className="insp-card">
        <div
          key={nudge}
          className={"insp-target" + (count ? "" : " empty") + (nudge ? " nudge" : "")}
          title={count ? undefined : t("Click to add a hit, drag to select")}
        >
          <div className="insp-target-row">
            <span>{count ? tn(count, "{count} hit", "{count} hits") : t("Nothing selected")}</span>
            <span className="insp-target-meta">{count ? span : ""}</span>
          </div>
        </div>
        <div className="insp-note-grid">
          {TOOLS.map((tool) => {
            const Icon = tool.icon;
            const state = ed.toolState(tool.id);
            const on = tool.id !== "quantize" && state.on;
            return (
              <button
                key={tool.id}
                data-tone={tool.tone}
                className={on ? "is-on" : ""}
                aria-pressed={tool.id === "quantize" ? undefined : on}
                onClick={needsSelection(state.ok, () => ed.tool(tool.id))}
                title={`${t(TOOL_TIPS[tool.id])}${tool.key ? ` (${tool.key})` : ""}`}
              >
                <Icon /> {t(tool.label)}
              </button>
            );
          })}
          <button
            className="insp-note-delete"
            data-tone="danger"
            onClick={needsSelection(count > 0, () => ed.tool("delete"))}
            title={t("Delete (Del)")}
          >
            <I.trash /> {t("Delete")}
          </button>
        </div>
        <div className="insp-knob">
          <span>{t("Grid")}</span>
          <label className="edit-snap" title={t("New and moved hits snap to this grid")}>
            <I.grid />
            <select value={ed.snap} onChange={(e) => ed.setSnap(e.target.value)} aria-label={t("Grid")}>
              {SNAP_OPTIONS.map((option) => (
                <option key={option} value={option}>{option === "off" ? t("Free") : option}</option>
              ))}
            </select>
          </label>
        </div>
      </section>
    </aside>
  );
}
