import { useEffect, useState } from "react";
import { I } from "../../../icons.jsx";
import { t } from "../../../i18n/index.js";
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

// A rail action that needs a selection nudges its target when there is none.
export function useNudge() {
  const [nudge, setNudge] = useState(0);
  const needs = (ready, run) => () => (ready ? run() : setNudge((n) => n + 1));
  return [nudge, needs];
}

// The bar above an editor's roll, the same in every part: transport, song
// map, view controls and history. `loop`, `zoom` and `help` carry each
// editor's own titles and handlers; `before` and `children` add controls at
// the start and end of the view controls, `afterLoop` one beside Loop.
export function EditToolbar({ playing, onPlay, playDisabled, loop, afterLoop, time, map, duration, before, zoom, help, history, children }) {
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
        <div className="edit-zoom">
          <button onClick={zoom.out} disabled={zoom.disabled} aria-label={t("Zoom out")} title={zoom.outTitle}><I.minus /></button>
          <button onClick={zoom.in} disabled={zoom.disabled} aria-label={t("Zoom in")} title={zoom.inTitle}><I.plus /></button>
        </div>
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
        <div className="edit-history">
          <button onClick={history.undo} disabled={!history.canUndo} title={t("Undo (Ctrl+Z)")}><I.undo aria-hidden="true" /> {t("Undo")}</button>
          <button onClick={history.redo} disabled={!history.canRedo} title={t("Redo (Ctrl+Shift+Z)")}><I.redo aria-hidden="true" /> {t("Redo")}</button>
        </div>
        {children}
      </div>
    </div>
  );
}
