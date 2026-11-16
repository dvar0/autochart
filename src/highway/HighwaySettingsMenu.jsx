// The Highway button and its settings panel, shared by the single preview and
// compare. Tilt and lyrics are kept in this browser and shared by every
// highway on screen, so a change shows on all of them at once.
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.js";
import { STEM_STYLES, STYLED_STEMS, setStemStyle, useStemStyles } from "./stemStyle.js";
import StemIcon from "./StemIcon.jsx";
import { drawStemStylePreview } from "./stemStylePreview.js";
import { I } from "../icons.jsx";

const TILT_KEY = "highway.tilt";
const LYRICS_KEY = "highway.lyrics";
const DEFAULT_TILT = 1.75;
const MIN_TILT = 0.5;
const MAX_TILT = 4;
const TILT_STEP = 0.25;

function readTilt() {
  try {
    const n = Number(localStorage.getItem(TILT_KEY));
    return Number.isFinite(n) && n >= MIN_TILT && n <= MAX_TILT ? n : DEFAULT_TILT;
  } catch {
    return DEFAULT_TILT;
  }
}
function readLyrics() {
  try {
    const value = localStorage.getItem(LYRICS_KEY);
    return value === null ? true : value === "true";
  } catch {
    return true;
  }
}

let current = { tilt: readTilt(), lyrics: readLyrics() };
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
  try { localStorage.setItem(TILT_KEY, String(tilt)); } catch { /* browser storage unavailable */ }
  update({ tilt });
}
export function toggleHighwayLyrics() {
  const lyrics = !current.lyrics;
  try { localStorage.setItem(LYRICS_KEY, String(lyrics)); } catch { /* browser storage unavailable */ }
  update({ lyrics });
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

// One style, drawn small in the stem's color.
function StylePreview({ style, stem, on, onPick }) {
  const canvasRef = useRef(null);
  useEffect(() => {
    if (canvasRef.current) drawStemStylePreview(canvasRef.current, style.id, stem.id, stem.color);
  }, [style.id, stem.id, stem.color]);
  return (
    <button type="button" className={"stem-view-style" + (on ? " on" : "")} aria-pressed={on} onClick={onPick}>
      <canvas ref={canvasRef} aria-hidden="true" />
      <span>{t(style.label)}</span>
    </button>
  );
}

// `open`/`onOpenChange` are optional: a preview that must close the panel
// itself (going full screen) passes them. `activeStem` is the stem on the
// stage; the stem view opens on it.
export default function HighwaySettingsMenu({ open: openProp, onOpenChange, activeStem = "" }) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpenState = onOpenChange || setOwnOpen;
  const [stem, setStem] = useState("mix");
  const picked = STYLED_STEMS.find((row) => row.id === stem) || STYLED_STEMS[0];
  const setOpen = (next) => {
    if (next && STYLED_STEMS.some((row) => row.id === activeStem)) setStem(activeStem);
    setOpenState(next);
  };
  const { tilt, lyrics } = useHighwaySettings();
  const stemStyles = useStemStyles();
  return (
    <div className="highway-menu">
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
              <StylePreview key={style.id} style={style} stem={picked} on={stemStyles[picked.id] === style.id} onPick={() => setStemStyle(picked.id, style.id)} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
