// Keyboard -> play actions. Pure mapping helpers plus a thin window listener.
// Bindings are { action: [KeyboardEvent.code, ...] }. Events carry KeyboardEvent.timeStamp (when the key went
// down, not when the handler ran).
import { eventTime } from "./timestamp.js";
import { isMenuAction } from "../actions.js";

export const DEFAULT_KEYBOARD = Object.freeze({
  guitar: {
    green: ["KeyA"], red: ["KeyS"], yellow: ["KeyD"], blue: ["KeyF"], orange: ["KeyG"],
    strumUp: ["ArrowUp"], strumDown: ["ArrowDown", "Enter"],
    starPower: ["Space", "ShiftRight"], whammy: [],
    pause: ["KeyP"], restart: ["Backspace"],
  },
  drums: {
    kick: ["Space"], kick2: [], red: ["KeyS"], yellowTom: ["KeyD"], blueTom: ["KeyF"], greenTom: ["KeyG"],
    yellowCymbal: ["KeyE"], blueCymbal: ["KeyR"], greenCymbal: ["KeyT"],
    pause: ["KeyP"], restart: ["Backspace"],
  },
});

/** code -> [actions] */
export function invertBindings(map) {
  const out = new Map();
  for (const [action, codes] of Object.entries(map || {})) {
    for (const code of codes || []) {
      if (!out.has(code)) out.set(code, []);
      out.get(code).push(action);
    }
  }
  return out;
}

export function isTypingTarget(target) {
  if (!target) return false;
  const tag = String(target.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target.isContentEditable);
}

/**
 * Map one key event to inputs. `held` is a Set of codes currently down (mutated).
 * @returns {{ inputs: {action:string,value:number,time:number}[], consume: boolean }}
 */
export function mapKeyEvent(event, lookup, held, now) {
  const none = { inputs: [], consume: false };
  if (!event || !event.code) return none;
  const down = event.type === "keydown";
  if (!down && event.type !== "keyup") return none;
  const actions = lookup.get(event.code);
  if (!actions || !actions.length) return none;
  if (down) {
    if (event.repeat || held.has(event.code)) return { inputs: [], consume: true };
    if (event.ctrlKey || event.metaKey || event.altKey) return none;
    if (isTypingTarget(event.target)) return none;
    held.add(event.code);
  } else {
    if (!held.has(event.code)) return { inputs: [], consume: true };
    held.delete(event.code);
  }
  const time = eventTime(event.timeStamp, now);
  return { inputs: actions.map((action) => ({ action, value: down ? 1 : 0, time })), consume: true };
}

/** Releases for everything held (window blur). */
export function releaseAll(lookup, held, now) {
  const inputs = [];
  for (const code of held) for (const action of lookup.get(code) || []) inputs.push({ action, value: 0, time: now });
  held.clear();
  return inputs;
}

/**
 * @param {object} o
 * @param {EventTarget} o.target  window
 * @param {() => Map} o.getLookup  current code lookup
 * @param {(input) => void} o.emit
 * @param {(code:string, event) => boolean} [o.offerRaw]  learn route; true = consumed
 * @param {() => boolean} [o.capture]  swallow bound keys so app shortcuts do not see them
 */
export function createKeyboardSource({ target, getLookup, emit, offerRaw, capture = () => true, now = () => performance.now() }) {
  const held = new Set();
  const onKey = (e) => {
    if (e.type === "keydown" && !e.repeat && offerRaw && offerRaw({ dev: "key", code: e.code }, e)) {
      e.preventDefault?.(); e.stopImmediatePropagation?.();
      return;
    }
    const r = mapKeyEvent(e, getLookup(), held, now());
    for (const i of r.inputs) emit({ ...i, device: "keyboard" });
    // Song-control keys are taken even when the run is not capturing: a paused run must still hear its Start key.
    const menu = r.inputs.length > 0 && r.inputs.every((i) => isMenuAction(i.action));
    if (r.consume && (capture() || menu)) { e.preventDefault?.(); e.stopImmediatePropagation?.(); }
  };
  const onBlur = () => { for (const i of releaseAll(getLookup(), held, now())) emit({ ...i, device: "keyboard" }); };
  // Capture is passed as { capture: true }: some Node versions' EventTarget
  // (Node 24) leave a listener in place when removeEventListener gets a bare `true`.
  const CAPTURE = { capture: true };
  return {
    start() {
      target.addEventListener("keydown", onKey, CAPTURE);
      target.addEventListener("keyup", onKey, CAPTURE);
      target.addEventListener("blur", onBlur);
    },
    stop() {
      target.removeEventListener("keydown", onKey, CAPTURE);
      target.removeEventListener("keyup", onKey, CAPTURE);
      target.removeEventListener("blur", onBlur);
      onBlur();
    },
    held,
  };
}
