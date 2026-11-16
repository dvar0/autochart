import { useMemo } from "react";
import DensityStrip from "../../highway/DensityStrip.jsx";
import { DRUM_COLORS, KICK_COLOR } from "../../data/notePalette.js";
import { I } from "../../icons.jsx";
import { DIFF } from "../../data/difficultyMetadata.js";
import { msg, t } from "../../i18n/index.js";
import { PartIcon } from "./parts.jsx";
import { takeCardName } from "./takeNames.js";
import WorkTabs from "./WorkTabs.jsx";

const LANES = DRUM_COLORS;
const KICK = KICK_COLOR;

function fmtTime(seconds) {
  const total = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// The Edit and Inpaint tabs on drums: a piano roll with one row per pad
// (kick at the bottom, as players read it), cymbals as diamonds. For now it
// holds eight bars from the take's first note, still.
const ROLL_ROWS = [
  { lane: 3, label: msg("Green"), color: LANES[3] },
  { lane: 2, label: msg("Blue"), color: LANES[2] },
  { lane: 1, label: msg("Yellow"), color: LANES[1] },
  { lane: 0, label: msg("Red"), color: LANES[0] },
  { lane: -1, label: msg("Kick"), color: KICK },
];
const ROLL_BARS = 8;

// [sixteenth, lane, cymbal] for the eight bars from the take's first note.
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
    if (note.kick) marks.push([at, -1, false]);
    for (const lane of note.frets) marks.push([at, lane, note.cymbals?.includes(lane)]);
  }
  return marks;
}

// The bottom of Inpaint and Edit on drums: the guitar editor's toolbar, all
// of it off for now, over the still roll.
export function DrumEditTimeline({ take, difficulty }) {
  const rowH = 26;
  const w = 1000;
  const h = ROLL_ROWS.length * rowH;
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
              {ROLL_ROWS.map((row) => (
                <span key={row.lane} style={{ "--row": row.color }}>{t(row.label)}</span>
              ))}
            </div>
            <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="drum-roll-svg" aria-label={t("Drum piano roll")}>
              {ROLL_ROWS.map((row, index) => (
                <rect key={row.lane} x={0} y={index * rowH} width={w} height={rowH} fill={row.color} fillOpacity={index % 2 ? 0.05 : 0.09} />
              ))}
              {Array.from({ length: ROLL_BARS * 4 + 1 }, (_, beat) => (
                <line key={beat} x1={beat * 4 * step} x2={beat * 4 * step} y1={0} y2={h} stroke="currentColor" strokeOpacity={beat % 4 === 0 ? 0.28 : 0.08} vectorEffect="non-scaling-stroke" />
              ))}
            </svg>
            <div className="drum-roll-notes">
              {rollMarks.map(([at, lane, cymbal], index) => {
                const row = ROLL_ROWS.findIndex((item) => item.lane === lane);
                return (
                  <i
                    key={index}
                    className={cymbal ? "cymbal" : lane === -1 ? "kick" : ""}
                    style={{ left: `${(at / (ROLL_BARS * 16)) * 100}%`, top: `${((row + 0.5) / ROLL_ROWS.length) * 100}%`, "--row": ROLL_ROWS[row].color }}
                  />
                );
              })}
            </div>
          </div>
        ) : (
          <p className="drum-roll-empty">
            <b>{t("No {difficulty} drum take yet", { difficulty: DIFF[difficulty]?.name || difficulty })}</b>
            <span>{t("Make one on the Generate tab, or pick another difficulty.")}</span>
          </p>
        )}
      </div>
    </section>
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

const DRUM_ACTIONS = [
  { id: "cymbal", label: msg("Cymbal"), icon: CymbalMark, tone: "cymbal" },
  { id: "doubleKick", label: msg("2x kick"), icon: KickMark, tone: "kick" },
  { id: "starPower", label: msg("Star power"), icon: I.starOutline, tone: "sp" },
  { id: "fill", label: msg("Drum fill"), icon: I.bolt, tone: "tap" },
  { id: "solo", label: msg("Solo"), icon: I.spark, tone: "solo" },
  { id: "quantize", label: msg("Snap to grid"), icon: I.grid },
];

// The rail on drums: the guitar editor's panel with the drum tools, all off
// until drum editing exists.
export function DrumEditRail({ project, take, difficulty }) {
  const regen = project.workTab === "regen";
  return (
    <aside className="console-rail edit-inspector drum-edit-rail">
      <WorkTabs project={project} />
      <section className="insp-card">
        <div className="drum-edit-rail-part">
          <PartIcon part="drums" />
          <span>{t("{difficulty} drums", { difficulty: DIFF[difficulty]?.name || difficulty })}</span>
          <span className="drum-edit-rail-take">{take ? takeCardName(take, project.generators || []) : t("No take")}</span>
        </div>
        <div className="insp-target empty">
          <div className="insp-target-row"><span>{t("Nothing selected")}</span></div>
        </div>
        {regen ? (
          <button className="gen-cta" disabled>{t("Drums can't be inpainted yet")}</button>
        ) : (
          <>
            <div className="insp-note-grid">
              {DRUM_ACTIONS.map((action) => {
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
          </>
        )}
        <p className="drum-edit-note">{t("Mock-up: drum editing isn't built yet.")}</p>
      </section>
    </aside>
  );
}
