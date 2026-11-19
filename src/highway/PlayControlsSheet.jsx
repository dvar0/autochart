// The Controls sheet: every action of the part being played with the key, controller button and MIDI note
// bound to it. Click a row, then press the new input on any device (Esc cancels).
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.js";
import { I } from "../icons.jsx";
import { FRET_COLORS, DRUM_COLORS, KICK_COLOR, OPEN_NOTE_COLOR } from "../data/notePalette.js";
import { MENU_ACTIONS, actionsFor, bindingKind } from "../lib/play/actions.js";
import { usePlayBindings } from "./playBindings.js";

const STAR_COLOR = "#7fdcff";
const ACTION_COLORS = {
  green: FRET_COLORS[0], red: FRET_COLORS[1], yellow: FRET_COLORS[2], blue: FRET_COLORS[3], orange: FRET_COLORS[4],
  strumUp: OPEN_NOTE_COLOR, strumDown: OPEN_NOTE_COLOR, starPower: STAR_COLOR, whammy: OPEN_NOTE_COLOR,
  kick: KICK_COLOR, kick2: KICK_COLOR,
  yellowTom: DRUM_COLORS[1], blueTom: DRUM_COLORS[2], greenTom: DRUM_COLORS[3],
  yellowCymbal: DRUM_COLORS[1], blueCymbal: DRUM_COLORS[2], greenCymbal: DRUM_COLORS[3],
};

function actionLabel(action) {
  switch (action) {
    case "green": return t("Green");
    case "red": return t("Red");
    case "yellow": return t("Yellow");
    case "blue": return t("Blue");
    case "orange": return t("Orange");
    case "strumUp": return t("Strum up");
    case "strumDown": return t("Strum down");
    case "starPower": return t("Star power");
    case "whammy": return t("Whammy");
    case "kick": return t("Kick");
    case "kick2": return t("Kick 2");
    case "yellowTom": return t("Yellow tom");
    case "blueTom": return t("Blue tom");
    case "greenTom": return t("Green tom");
    case "yellowCymbal": return t("Yellow cymbal");
    case "blueCymbal": return t("Blue cymbal");
    case "greenCymbal": return t("Green cymbal");
    case "pause": return t("Start / pause");
    case "restart": return t("Restart");
    default: return action;
  }
}

function keyLabel(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad/.test(code)) return `Num ${code.slice(6)}`;
  const names = {
    ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Space: t("Space"), Enter: t("Enter"),
    ShiftLeft: t("Left Shift"), ShiftRight: t("Right Shift"), ControlLeft: "Ctrl", ControlRight: "Ctrl",
    Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", BracketLeft: "[", BracketRight: "]",
    Minus: "-", Equal: "=", Backquote: "`", Tab: "Tab", Backspace: "Backspace",
  };
  return names[code] || code;
}

function entryLabel(device, entry) {
  if (device === "keyboard") return keyLabel(entry);
  if (device === "midi") return t("Note {n}", { n: entry });
  if (entry.type === "button") return t("Button {n}", { n: entry.index });
  if (entry.type === "axis") return t("Axis {n}", { n: `${entry.index}${entry.dir > 0 ? "+" : "−"}` });
  return t("Axis {n}", { n: entry.index });
}

function useControllerCount() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const scan = () => {
      try { setCount([...(navigator.getGamepads?.() || [])].filter(Boolean).length); } catch { setCount(0); }
    };
    scan();
    window.addEventListener("gamepadconnected", scan);
    window.addEventListener("gamepaddisconnected", scan);
    return () => {
      window.removeEventListener("gamepadconnected", scan);
      window.removeEventListener("gamepaddisconnected", scan);
    };
  }, []);
  return count;
}

function midiStatus(result) {
  if (!result) return t("Drums only");
  if (result.ok) return result.inputs?.length ? t("Kit connected") : t("No kit found");
  if (result.error === "unsupported") return t("Not supported");
  return t("Not allowed");
}

// `hub` runs while the sheet is open (it listens for the learned input); `part` picks the binding set.
export default function PlayControlsSheet({ hub, part, midi, onClose }) {
  const bindings = usePlayBindings();
  const controllers = useControllerCount();
  const kind = bindingKind(part);
  const actions = actionsFor(kind);
  const [learning, setLearning] = useState(null);
  const learningRef = useRef(null);
  learningRef.current = learning;
  const drums = kind === "drums";

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape" && !learningRef.current) { event.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => () => hub?.cancelLearn(), [hub]);

  const learn = (action) => {
    if (!hub) return;
    setLearning(action);
    hub.learn(action).then(() => setLearning((now) => (now === action ? null : now)));
  };
  const resetAll = () => {
    hub?.cancelLearn();
    setLearning(null);
    for (const device of ["keyboard", "gamepad", "midi"]) bindings.reset(device, kind);
  };
  const cell = (action, device) => {
    const list = bindings.get(device, kind)[action] || [];
    return list.length ? list.map((entry) => entryLabel(device, entry)).join(", ") : "—";
  };

  return (
    <>
      <div className="settings-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <section className="settings-sheet play-controls" role="dialog" aria-label={t("Controls")}>
        <header className="ms-head">
          <h2>{t("Controls")}</h2>
          <button type="button" className="ms-reset" onClick={resetAll}>{t("Reset to defaults")}</button>
          <button type="button" className="ms-close" onClick={onClose} aria-label={t("Close controls")} title={t("Close (Esc)")}>
            <I.plus />
          </button>
        </header>
        <div className="settings-sheet-body">
          <div className="play-controls-status">
            <span className="play-controls-pill on">{t("Keyboard")}</span>
            <span className={"play-controls-pill" + (controllers ? " on" : "")}>{controllers ? t("Controller connected") : t("No controller")}</span>
            <span className={"play-controls-pill" + (drums && midi?.ok && midi.inputs?.length ? " on" : "")}>{t("MIDI")}: {drums ? midiStatus(midi) : midiStatus(null)}</span>
          </div>
          <div className={"play-controls-grid" + (drums ? " has-midi" : "")} role="list">
            <div className="play-controls-head" aria-hidden="true">
              <span />
              <span>{t("Keyboard")}</span>
              <span>{t("Controller")}</span>
              {drums && <span>MIDI</span>}
            </div>
            {actions.map((action) => (
              <button
                key={action}
                type="button"
                role="listitem"
                className={"play-controls-row" + (learning === action ? " is-learning" : "") + (action === MENU_ACTIONS[0] ? " is-song-first" : "")}
                style={{ "--dot": ACTION_COLORS[action] || "var(--purple-bri)" }}
                onClick={() => (learning === action ? (hub?.cancelLearn(), setLearning(null)) : learn(action))}
                title={learning === action ? t("Press a key or button. Esc cancels.") : t("Click, then press the new input")}
              >
                <span className="play-controls-name"><i aria-hidden="true" />{actionLabel(action)}</span>
                {learning === action ? (
                  <span className="play-controls-wait">{t("Press a key…")}</span>
                ) : (
                  <>
                    <span className="play-controls-bind">{cell(action, "keyboard")}</span>
                    <span className="play-controls-bind">{cell(action, "gamepad")}</span>
                    {drums && <span className="play-controls-bind">{cell(action, "midi")}</span>}
                  </>
                )}
              </button>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
