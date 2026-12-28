import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { I } from "../../../icons.jsx";
import { t } from "../../../i18n/index.js";
import { fitSnap, snapFits } from "./chartEditor.js";
import { fmtTime } from "../useGenerateProject.js";

const HISTORY_CAP = 100;

// An editor session is { key, doc, past, future } (plus whatever else the
// editor keeps beside it). `key` names the take the doc is saved into.
export function pushHistory(session, doc, key) {
  return { ...session, key, doc, past: [...session.past, session.doc].slice(-HISTORY_CAP), future: [] };
}

export function travelHistory(session, back, key) {
  const from = back ? session.past : session.future;
  return {
    ...session,
    key,
    doc: from[from.length - 1],
    past: back ? session.past.slice(0, -1) : [...session.past, session.doc],
    future: back ? [...session.future, session.doc] : session.future.slice(0, -1),
  };
}

// The stage's clock for the drums and vocals editors: its time, whether it
// plays, and its length, followed every frame while the editor is open. The
// time only counts as changed after `step` seconds, so a display that shows
// whole seconds doesn't re-render at frame rate.
export function useHighwayClock(highwayRef, active, step = 0.02) {
  const [clock, setClock] = useState({ time: 0, playing: false, duration: 0 });
  useEffect(() => {
    if (!active) return undefined;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      const playing = Boolean(h?.isPlaying?.());
      const duration = h?.getProgress?.()?.duration || 0;
      setClock((now) => (Math.abs(now.time - time) < step && now.playing === playing && now.duration === duration ? now : { time, playing, duration }));
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active, highwayRef, step]);
  return clock;
}

export const SNAP_OPTIONS = ["off", "1/4", "1/8", "1/12", "1/16", "1/24", "1/32", "1/48", "1/64", "1/96", "1/128", "1/192", "1/256"];

// The grid in use: the picked one, or the nearest coarser that the chart's
// resolution can place exactly.
export const fitGrid = (resolution, snap) => fitSnap(resolution, snap, SNAP_OPTIONS);

// The editing keys every part shares, by name: Ctrl+A, C, X and V, and the
// Ctrl+D (a copy right after the selection), and the arrows (Left/Right step the selection along the grid, Up/Down across the
// lanes). Null for any other key.
export function editShortcut(e) {
  const mod = e.ctrlKey || e.metaKey;
  if (e.altKey) return null;
  if (mod && !e.shiftKey) {
    const named = { a: "selectAll", c: "copy", x: "cut", v: "paste", d: "duplicate" }[e.key.toLowerCase()];
    if (named) return named;
  }
  if (mod) return null;
  return { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" }[e.key] || null;
}

// A row of the rail: a name and a segmented pick. `items` are
// { id, label, title }; `value` the lit one (none lit for a mixed selection);
// `disabled` dims the whole control.
export function RailSegments({ label, items, value, onPick, disabled = false, className = "" }) {
  return (
    <div className="insp-knob">
      <span>{label}</span>
      <div className={"segmented insp-segments " + className} role="radiogroup" aria-label={label}>
        {items.map((item) => (
          <button
            key={item.id}
            role="radio"
            className={value === item.id ? "active" : ""}
            aria-checked={value === item.id}
            disabled={disabled}
            onClick={() => onPick(item.id)}
            title={item.title}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// Paste placing, the same in every part: Ctrl+V (or Paste) picks the copied
// notes up as a faint copy that follows the pointer along the roll, on the
// grid, starting at the playhead; a click (or Enter, or Ctrl+V again) puts
// them down there, Esc or a right-click lets go. `paste` is null or
// { items, pos }: `items` the copied notes (ticks from 0), `pos.current` the
// tick the copy's first note sits on. The roll moves `pos.current` and
// repaints without a re-render; `take()` ends the placing and returns
// { items, at } for the editor to apply.
export function usePastePlacement() {
  const [paste, setPaste] = useState(null);
  const pasteRef = useRef(null);
  pasteRef.current = paste;
  const start = useCallback((items, at) => setPaste({ items, pos: { current: Math.max(0, Math.round(at)) } }), []);
  const cancel = useCallback(() => setPaste(null), []);
  const take = useCallback(() => {
    const now = pasteRef.current;
    if (!now) return null;
    pasteRef.current = null;
    setPaste(null);
    return { items: now.items, at: now.pos.current };
  }, []);
  return { paste, start, cancel, take };
}

// The mouse-and-keys ? at the head of an editor's rail card. Its menu
// (`children`, an .edit-menu.edit-help) is fixed to the window under the
// button, so the scrolling rail never clips it, and scrolls inside itself
// when the window is short.
export function HelpButton({ open, onToggle, children, label = null }) {
  const buttonRef = useRef(null);
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return undefined;
    }
    const measure = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect) return;
      const top = Math.round(rect.bottom + 6);
      const right = Math.max(8, Math.round(window.innerWidth - rect.right));
      setPos((now) => (now && now.top === top && now.right === right ? now : { top, right }));
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open]);
  return (
    <div
      className="edit-menu-wrap rail-help"
      style={pos ? { "--help-top": `${pos.top}px`, "--help-right": `${pos.right}px` } : undefined}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        ref={buttonRef}
        type="button"
        className="rail-help-btn"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={label || t("Mouse and keys")}
        title={label || t("Mouse and keys")}
      >
        ?
      </button>
      {open && children}
    </div>
  );
}

// The grid new and moved notes snap to, in the toolbar of every part.
export function GridPick({ value, onChange, title, resolution = 192, disabled = false }) {
  return (
    <label className={"edit-snap" + (disabled ? " is-off" : "")} title={title}>
      <I.grid />
      <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} aria-label={t("Grid")}>
        {SNAP_OPTIONS.map((option) => (
          <option key={option} value={option} disabled={!snapFits(resolution, option)}>{option === "off" ? t("Free") : option}</option>
        ))}
      </select>
    </label>
  );
}

// The bar above an editor's roll, the same in every part: transport, song
// map, view controls and history. `loop` and `zoom` carry each editor's own
// titles and handlers; `help` ({ open, toggle, content }) is optional — with
// it, a ? button opens the mouse-and-keys menu (the editors whose ? sits in
// their rail card pass nothing here); `grid` is { value, onChange, title }
// for the snap grid; `before` and `children` add controls at the start and
// end of the view controls, `afterLoop` one beside Loop.
// The clap beside Loop (see useHitClap): its volume shows while it's on.
export function ClapControl({ clap }) {
  return (
    <div className="edit-clap">
      <button
        className={"transport-btn ghost edit-loop" + (clap.on ? " on" : "")}
        onClick={clap.toggle}
        disabled={clap.disabled}
        aria-pressed={clap.on}
        title={t("Clap on every note while it plays (M)")}
      >
        <I.clap aria-hidden="true" /> {t("Clap")}
      </button>
      {clap.on && (
        <input
          className="volume-slider"
          type="range"
          min={0.05}
          max={1}
          step={0.05}
          value={clap.volume}
          onChange={(e) => clap.setVolume(Number(e.target.value))}
          disabled={clap.disabled}
          aria-label={t("Clap volume")}
          title={t("Clap volume")}
        />
      )}
    </div>
  );
}

export function EditToolbar({ playing, onPlay, playDisabled, loop, afterLoop, time, map, duration, before, grid, zoom, help, history, children }) {
  return (
    <div className="edit-toolbar">
      <div className="edit-transport">
        <button className="transport-btn" onClick={onPlay} disabled={playDisabled} title={t("Play / pause (Space)")}>
          {playing ? <><I.pause aria-hidden="true" /> {t("Pause")}</> : <><I.play aria-hidden="true" /> {t("Play")}</>}
        </button>
        <button
          className={"transport-btn ghost edit-loop" + (loop.on ? " on" : "")}
          onClick={loop.onClick}
          disabled={loop.disabled}
          aria-pressed={loop.on}
          title={loop.title}
        >
          <I.loop aria-hidden="true" /> {loop.label}
        </button>
        {afterLoop}
        <span className="transport-time">{fmtTime(time)}</span>
      </div>
      <div className="edit-map">
        {map}
        <span className="transport-time">{fmtTime(duration)}</span>
      </div>
      <div className="edit-view-controls">
        {before}
        {grid && <GridPick {...grid} />}
        <div className="edit-zoom">
          <button onClick={zoom.out} disabled={zoom.disabled} aria-label={t("Zoom out")} title={zoom.outTitle}><I.minus /></button>
          <button onClick={zoom.in} disabled={zoom.disabled} aria-label={t("Zoom in")} title={zoom.inTitle}><I.plus /></button>
        </div>
        {help && (
          <div className="edit-menu-wrap" onPointerDown={(e) => e.stopPropagation()}>
            <button
              className="edit-icon-btn"
              onClick={help.toggle}
              aria-expanded={help.open}
              aria-label={t("Mouse and keys")}
              title={t("Mouse and keys")}
            >
              ?
            </button>
            {help.open && help.content}
          </div>
        )}
        <div className="edit-history">
          <button onClick={history.undo} disabled={!history.canUndo} title={t("Undo (Ctrl+Z)")}><I.undo aria-hidden="true" /> {t("Undo")}</button>
          <button onClick={history.redo} disabled={!history.canRedo} title={t("Redo (Ctrl+Shift+Z)")}><I.redo aria-hidden="true" /> {t("Redo")}</button>
        </div>
        {children}
      </div>
    </div>
  );
}
