import { useMemo } from "react";
import DensityStrip from "../../highway/DensityStrip.jsx";
import { FRET_COLORS, OPEN_NOTE_COLOR } from "../../data/notePalette.js";
import { I } from "../../icons.jsx";
import { DIFF } from "../../data/difficultyMetadata.js";
import { msg, t } from "../../i18n/index.js";
import { PartIcon } from "./parts.jsx";
import { takeCardName } from "./takeNames.js";
import WorkTabs from "./WorkTabs.jsx";
import { fmtTime } from "./useGenerateProject.js";

// The Edit and Inpaint tabs on bass: a piano roll with one row per fret (open
// at the bottom, as players read it). For now it holds eight bars from the
// take's first note, still.
const BASS_ROWS = [
  { lane: 4, label: msg("Orange"), color: FRET_COLORS[4] },
  { lane: 3, label: msg("Blue"), color: FRET_COLORS[3] },
  { lane: 2, label: msg("Yellow"), color: FRET_COLORS[2] },
  { lane: 1, label: msg("Red"), color: FRET_COLORS[1] },
  { lane: 0, label: msg("Green"), color: FRET_COLORS[0] },
  { lane: -1, label: msg("Open"), color: OPEN_NOTE_COLOR },
];
const ROLL_BARS = 8;

// [sixteenth, lane] for the eight bars from the take's first note; an open
// note is lane -1.
function rollNotes(track) {
  const notes = track?.notes || [];
  if (!notes.length) return [];
  const resolution = track.song?.resolution || 192;
  const bar = resolution * 4;
  const start = Math.floor(notes[0].tick / bar) * bar;
  const end = start + bar * ROLL_BARS;
  const marks = [];
  for (const note of notes) {
    if (note.tick < start) continue;
    if (note.tick >= end) break;
    const at = ((note.tick - start) / resolution) * 4;
    if (note.kick || note.open) marks.push([at, -1]);
    for (const lane of note.frets) marks.push([at, lane]);
  }
  return marks;
}

// The bottom of Inpaint and Edit on bass: the guitar editor's toolbar, all of
// it off for now, over the still roll.
export function PartEditTimeline({ take, difficulty }) {
  const rowH = 22;
  const w = 1000;
  const h = BASS_ROWS.length * rowH;
  const step = w / (ROLL_BARS * 16);
  const notes = take?.track?.notes || [];
  const duration = take?.meta?.durationSec || 0;
  const rollMarks = useMemo(() => rollNotes(take?.track), [take]);
  return (
    <section className="edit-timeline drum-edit-mock">
      <div className="edit-toolbar">
        <div className="edit-transport">
          <button className="transport-btn" disabled><I.play aria-hidden="true" /> {t("Play")}</button>
          <button className="transport-btn ghost edit-loop" disabled><I.loop aria-hidden="true" /> {t("Loop")}</button>
          <span className="transport-time">0:00</span>
        </div>
        <div className="edit-map">
          <div className="timeline drum-edit-map"><DensityStrip lanes={[{ notes }]} duration={duration} /></div>
          <span className="transport-time">{fmtTime(duration)}</span>
        </div>
        <div className="edit-view-controls">
          <div className="edit-zoom">
            <button disabled aria-label={t("Zoom out")}><I.minus /></button>
            <button disabled aria-label={t("Zoom in")}><I.plus /></button>
          </div>
          <div className="edit-history">
            <button disabled><I.undo aria-hidden="true" /> {t("Undo")}</button>
            <button disabled><I.redo aria-hidden="true" /> {t("Redo")}</button>
          </div>
        </div>
      </div>
      <div className="drum-roll">
        {take ? (
          <div className="drum-roll-box">
            <div className="drum-roll-labels">
              {BASS_ROWS.map((row) => (
                <span key={row.lane} style={{ "--row": row.color }}>{t(row.label)}</span>
              ))}
            </div>
            <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="drum-roll-svg" aria-label={t("Bass piano roll")}>
              {BASS_ROWS.map((row, index) => (
                <rect key={row.lane} x={0} y={index * rowH} width={w} height={rowH} fill={row.color} fillOpacity={index % 2 ? 0.05 : 0.09} />
              ))}
              {Array.from({ length: ROLL_BARS * 4 + 1 }, (_, beat) => (
                <line key={beat} x1={beat * 4 * step} x2={beat * 4 * step} y1={0} y2={h} stroke="currentColor" strokeOpacity={beat % 4 === 0 ? 0.28 : 0.08} vectorEffect="non-scaling-stroke" />
              ))}
            </svg>
            <div className="drum-roll-notes">
              {rollMarks.map(([at, lane], index) => {
                const row = BASS_ROWS.findIndex((item) => item.lane === lane);
                return (
                  <i
                    key={index}
                    className={lane === -1 ? "open" : ""}
                    style={{ left: `${(at / (ROLL_BARS * 16)) * 100}%`, top: `${((row + 0.5) / BASS_ROWS.length) * 100}%`, "--row": BASS_ROWS[row].color }}
                  />
                );
              })}
            </div>
          </div>
        ) : (
          <p className="drum-roll-empty">
            <b>{t("No {difficulty} bass take yet", { difficulty: DIFF[difficulty]?.name || difficulty })}</b>
            <span>{t("Make one on the Generate tab, or pick another difficulty.")}</span>
          </p>
        )}
      </div>
    </section>
  );
}

const BASS_ACTIONS = [
  { id: "tap", label: msg("Tap"), icon: I.bolt, tone: "tap" },
  { id: "force", label: msg("HOPO"), icon: I.chevsRight, tone: "force" },
  { id: "starPower", label: msg("Star power"), icon: I.starOutline, tone: "sp" },
  { id: "solo", label: msg("Solo"), icon: I.spark, tone: "solo" },
  { id: "quantize", label: msg("Snap to grid"), icon: I.grid },
];

// The rail on bass: the guitar editor's panel with the part's tools, all off
// until editing that part exists.
export function PartEditRail({ part, project, take, difficulty }) {
  const difficultyName = DIFF[difficulty]?.name || difficulty;
  return (
    <aside className="console-rail edit-inspector drum-edit-rail">
      <WorkTabs project={project} part={part} />
      <section className="insp-card">
        <div className="drum-edit-rail-part">
          <PartIcon part={part} />
          <span>{t("{difficulty} bass", { difficulty: difficultyName })}</span>
          <span className="drum-edit-rail-take">{take ? takeCardName(take, project.generators || []) : t("No take")}</span>
        </div>
        <div className="insp-target empty">
          <div className="insp-target-row"><span>{t("Nothing selected")}</span></div>
        </div>
        <div className="insp-note-grid">
          {BASS_ACTIONS.map((action) => {
            const Icon = action.icon;
            return (
              <button key={action.id} data-tone={action.tone} disabled>
                <Icon /> {t(action.label)}
              </button>
            );
          })}
          <button className="insp-note-delete" data-tone="danger" disabled><I.trash /> {t("Delete")}</button>
        </div>
        <div className="insp-knob">
          <span>{t("Grid")}</span>
          <label className="edit-snap">
            <I.grid />
            <select value="1/16" disabled aria-label={t("Grid")} onChange={() => {}}>
              <option value="1/16">1/16</option>
            </select>
          </label>
        </div>
        <p className="drum-edit-note">{t("Mock-up: bass editing isn't built yet.")}</p>
      </section>
    </aside>
  );
}
