import { useEffect, useRef, useState } from "react";
import { I } from "../../icons.jsx";
import { t } from "../../i18n/index.js";

// How fast the stage plays: slower to hear a part clearly, at the same pitch
// (the song or the stem picked, see GameEngine.setSpeed). A key like the
// stems' pill beside it: closed it shows the speed, and opens into the others
// on hover (or a tap). Below full speed it is lit, so a slowed song is never
// mistaken for the real tempo.
export const STAGE_SPEEDS = [0.25, 0.5, 0.75, 1];
const percent = (speed) => `${Math.round(speed * 100)}%`;

// The pick is kept while the app runs, across the tabs' stages.
let lastSpeed = 1;
export function useStageSpeed() {
  const [speed, setSpeedState] = useState(lastSpeed);
  const setSpeed = (value) => {
    lastSpeed = value;
    setSpeedState(value);
  };
  return [speed, setSpeed];
}

export default function StageSpeed({ speed, onChange }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (event) => { if (!rootRef.current?.contains(event.target)) setOpen(false); };
    const key = (event) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  const slow = speed !== 1;
  return (
    <div className={"stage-speed" + (open ? " is-open" : "") + (slow ? " is-slow" : "")} ref={rootRef} role="group" aria-label={t("Speed")}>
      <button
        type="button"
        className="stage-speed-current"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((value) => !value)}
        title={t("Play slower, at the same pitch")}
      >
        <I.speed aria-hidden="true" />
        <span>{percent(speed)}</span>
      </button>
      {STAGE_SPEEDS.filter((value) => value !== speed).map((value) => (
        <button
          key={value}
          type="button"
          className="stage-speed-key"
          onClick={() => {
            onChange(value);
            setOpen(false);
          }}
        >
          {percent(value)}
        </button>
      ))}
    </div>
  );
}
