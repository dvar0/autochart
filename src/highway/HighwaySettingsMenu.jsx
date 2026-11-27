// The Highway button and its settings panel, shared by the single preview and
// compare. Tilt, lyrics, kick dip and the classic look are kept in this browser and shared by every
// highway on screen, so a change shows on all of them at once.
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.js";
import { STEM_STYLES, STYLED_STEMS, setStemStyle, useStemStyles, WAVE_STYLES } from "./stemStyle.js";
import { stemLookWavePending, onStemLookWavePending } from "../pages/generate/stemLook.js";
import StemIcon from "./StemIcon.jsx";
import { drawStemStylePreview } from "./stemStylePreview.js";
import { I } from "../icons.jsx";
import useDismiss from "../hooks/useDismiss.js";
import { webglHighwaySupported } from "./HighwayRendererGL.js";
import { playBindings, usePlayBindings } from "./playBindings.js";
import { readStored, writeStored } from "../services/appSettings.js";

const TILT_KEY = "highway.tilt";
const LYRICS_KEY = "highway.lyrics";
const KICK_DIP_KEY = "highway.kickDip";
const CLASSIC_KEY = "highway.classic";
const VOLUME_KEY = "highway.volume";
const DEFAULT_TILT = 1.75;
const MIN_TILT = 0.5;
const MAX_TILT = 4;
const TILT_STEP = 0.25;

function readTilt() {
  const n = Number(readStored(TILT_KEY));
  return Number.isFinite(n) && n >= MIN_TILT && n <= MAX_TILT ? n : DEFAULT_TILT;
}
function readLyrics() {
  const value = readStored(LYRICS_KEY);
  return value === null ? true : value === "true";
}

function readKickDip() {
  return readStored(KICK_DIP_KEY) === "true";
}

function readClassic() {
  return readStored(CLASSIC_KEY) === "true";
}

// The single and compare highways share one volume, kept in this browser.
export function loadHighwayVolume() {
  const raw = readStored(VOLUME_KEY);
  if (raw === null) return 1;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
}
export function saveHighwayVolume(value) {
  writeStored(VOLUME_KEY, String(value));
}

let current = { tilt: readTilt(), lyrics: readLyrics(), kickDip: readKickDip(), classic: readClassic() };
const listeners = new Set();
function update(patch) {
  current = { ...current, ...patch };
  listeners.forEach((listener) => listener(current));
}

export function highwayTilt() {
  return current.tilt;
}
export function setHighwayTilt(value) {
  const tilt = Math.round(Math.max(MIN_TILT, Math.min(MAX_TILT, value)) * 100) / 100;
  writeStored(TILT_KEY, String(tilt));
  update({ tilt });
}
export function toggleHighwayLyrics() {
  const lyrics = !current.lyrics;
  writeStored(LYRICS_KEY, String(lyrics));
  update({ lyrics });
}

// On, a kick dips the whole drum highway. Off, only the note bar does.
export function highwayKickDip() {
  return current.kickDip;
}
export function toggleHighwayKickDip() {
  const kickDip = !current.kickDip;
  writeStored(KICK_DIP_KEY, String(kickDip));
  update({ kickDip });
}

// The classic highway is the canvas one: picked here, or the only one when
// this browser can't run the new one.
export function highwayClassic() {
  return current.classic || !webglHighwaySupported();
}
export function toggleHighwayClassic() {
  const classic = !current.classic;
  writeStored(CLASSIC_KEY, String(classic));
  update({ classic });
}

export function useHighwaySettings() {
  const [settings, setSettings] = useState(current);
  useEffect(() => {
    listeners.add(setSettings);
    setSettings(current);
    return () => listeners.delete(setSettings);
  }, []);
  return settings;
}

// One style, drawn small in the stem's color. busy: the style draws the
// waveform and it's still being made.
function StylePreview({ style, stem, on, busy, onPick }) {
  const canvasRef = useRef(null);
  useEffect(() => {
    if (canvasRef.current) drawStemStylePreview(canvasRef.current, style.id, stem.id, stem.color);
  }, [style.id, stem.id, stem.color]);
  return (
    <button type="button" className={"stem-view-style" + (on ? " on" : "")} aria-pressed={on} onClick={onPick}>
      <canvas ref={canvasRef} aria-hidden="true" />
      <span>{t(style.label)}</span>
      {busy && <span className="cta-spinner" aria-hidden="true" />}
    </button>
  );
}

// True while the stem being shown still waits for its waveform (stemLook.js).
function useStemWavePending(stemId) {
  const [pending, setPending] = useState(() => stemLookWavePending(stemId));
  useEffect(() => {
    const sync = () => setPending(stemLookWavePending(stemId));
    sync();
    return onStemLookWavePending(sync);
  }, [stemId]);
  return pending;
}

const OFFSET_STEP = 5;

// The input offset in milliseconds: − and + step it, or type it in. Kept with the play bindings.
function OffsetField() {
  const bindings = usePlayBindings();
  const value = Math.round(bindings.inputOffsetMs);
  const [draft, setDraft] = useState(null);
  const commit = (text) => {
    setDraft(null);
    const n = Number(text);
    if (text !== "" && Number.isFinite(n)) playBindings.setInputOffsetMs(Math.round(n));
  };
  return (
    <div className="calib">
      <button type="button" onClick={() => playBindings.setInputOffsetMs(value - OFFSET_STEP)} aria-label={t("Decrease input offset")}>−</button>
      <input
        className="calib-input"
        type="number"
        inputMode="numeric"
        step="1"
        value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => commit(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
        aria-label={t("Input offset in milliseconds")}
      />
      <span className="calib-unit">ms</span>
      <button type="button" onClick={() => playBindings.setInputOffsetMs(value + OFFSET_STEP)} aria-label={t("Increase input offset")}>+</button>
    </div>
  );
}

// `open`/`onOpenChange` are optional: a preview that must close the panel
// itself (going full screen) passes them. `activeStem` is the stem on the
// stage; the stem view opens on it.
// `onControls` opens the play Controls sheet; without it (a highway that can't be played) the button is off.
export default function HighwaySettingsMenu({ open: openProp, onOpenChange, activeStem = "", onControls = null }) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpenState = onOpenChange || setOwnOpen;
  const [stem, setStem] = useState("mix");
  const picked = STYLED_STEMS.find((row) => row.id === stem) || STYLED_STEMS[0];
  const setOpen = (next) => {
    if (next && STYLED_STEMS.some((row) => row.id === activeStem)) setStem(activeStem);
    setOpenState(next);
  };
  const menuRef = useRef(null);
  useDismiss(open, menuRef, () => setOpenState(false));
  const { tilt, lyrics, kickDip } = useHighwaySettings();
  const classic = highwayClassic();
  const canSwitch = webglHighwaySupported();
  const stemStyles = useStemStyles();
  const currentStyle = stemStyles[picked.id];
  const wavePending = useStemWavePending(picked.id);
  return (
    <div className="highway-menu" ref={menuRef}>
      <button type="button" className="transport-btn ghost highway-toggle" onClick={() => setOpen(!open)} title={t("Adjust visual highway settings")} aria-expanded={open}>
        {t("Highway")}
      </button>
      {open && (
        <div className="highway-settings-panel">
          <div className="settings-title">{t("Highway settings")}</div>
          <div className="settings-row">
            <div>
              <div className="settings-label">{t("Tilt")}</div>
              <div className="settings-hint">{t("Lower is flatter. Higher is steeper.")}</div>
            </div>
            <div className="calib">
              <button type="button" onClick={() => setHighwayTilt(tilt - TILT_STEP)} aria-label={t("Decrease highway tilt")}>−</button>
              <span className="calib-val">{tilt.toFixed(2)}</span>
              <button type="button" onClick={() => setHighwayTilt(tilt + TILT_STEP)} aria-label={t("Increase highway tilt")}>+</button>
            </div>
          </div>
          <div className="settings-row">
            <div>
              <div className="settings-label">{t("Lyrics")}</div>
              <div className="settings-hint">{t("Show lyric events from the chart.")}</div>
            </div>
            <button type="button" className={"visual-toggle" + (lyrics ? " on" : "")} onClick={toggleHighwayLyrics} aria-pressed={lyrics}>
              {lyrics ? t("On") : t("Off")}
            </button>
          </div>
          <div className="settings-row">
            <div>
              <div className="settings-label">{t("Kick dip")}</div>
              <div className="settings-hint">{t("The whole highway dips on a kick. The note bar always does.")}</div>
            </div>
            <button type="button" className={"visual-toggle" + (kickDip ? " on" : "")} onClick={toggleHighwayKickDip} aria-pressed={kickDip}>
              {kickDip ? t("On") : t("Off")}
            </button>
          </div>
          <div className="settings-row">
            <div>
              <div className="settings-label">{t("Classic highway")}</div>
              <div className="settings-hint">{canSwitch ? t("The original look. It can stutter on slower computers.") : t("This browser can only show the original look.")}</div>
            </div>
            <button type="button" className={"visual-toggle" + (classic ? " on" : "")} onClick={toggleHighwayClassic} aria-pressed={classic} disabled={!canSwitch}>
              {classic ? t("On") : t("Off")}
            </button>
          </div>
          <div className="settings-row">
            <div>
              <div className="settings-label">{t("Input offset")}</div>
              <div className="settings-hint">{t("Raise it if your hits land late.")}</div>
            </div>
            <OffsetField />
          </div>
          <div className="settings-row">
            <div>
              <div className="settings-label">{t("Controls")}</div>
              <div className="settings-hint">{t("Keys, buttons and drum pads for play mode.")}</div>
            </div>
            <button type="button" className="visual-toggle" onClick={() => onControls?.()} disabled={!onControls}>
              {t("Edit")}
            </button>
          </div>
          <div className="settings-row stem-view-head">
            <div>
              <div className="settings-label">{t("Stem view")}</div>
              <div className="settings-hint">{t("How each stem shows on the highway and in the editor.")}</div>
            </div>
            <label className="stem-view-picker" style={{ "--stem": picked.color }}>
              <StemIcon id={picked.id} />
              <span>{t(picked.label)}</span>
              <I.chev className="stem-view-chevron" aria-hidden="true" />
              <select value={picked.id} onChange={(event) => setStem(event.target.value)} aria-label={t("Stem")}>
                {STYLED_STEMS.map((row) => <option key={row.id} value={row.id}>{t(row.label)}</option>)}
              </select>
            </label>
          </div>
          <div className="stem-view-styles" role="group" aria-label={t("{stem} view", { stem: t(picked.label) })}>
            {STEM_STYLES.map((style) => (
              <StylePreview
                key={style.id}
                style={style}
                stem={picked}
                on={currentStyle === style.id}
                busy={currentStyle === style.id && wavePending && WAVE_STYLES.has(currentStyle)}
                onPick={() => setStemStyle(picked.id, style.id)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
