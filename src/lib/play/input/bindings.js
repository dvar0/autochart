// Persisted play bindings (keyboard codes, gamepad inputs, MIDI notes per action) and the input offset.
// Storage is localStorage under a versioned key; every access is guarded and the data is sanitised on load.
import { DEFAULT_KEYBOARD } from "./keyboard.js";
import { DEFAULT_GAMEPAD, bindingKey } from "./gamepad.js";
import { DEFAULT_MIDI } from "./midi.js";
import { actionsFor } from "../actions.js";

export const BINDINGS_KEY = "autochart.play.bindings.v1";
const KINDS = ["guitar", "drums"];
const DEVICES = ["keyboard", "gamepad", "midi"];
const DEFAULTS = { keyboard: DEFAULT_KEYBOARD, gamepad: DEFAULT_GAMEPAD, midi: DEFAULT_MIDI };

const clone = (x) => JSON.parse(JSON.stringify(x));

export function defaultBindings() {
  return { keyboard: clone(DEFAULT_KEYBOARD), gamepad: clone(DEFAULT_GAMEPAD), midi: clone(DEFAULT_MIDI), inputOffsetMs: 0 };
}

function cleanEntry(device, e) {
  if (device === "keyboard") return typeof e === "string" && e.length < 40 ? e : null;
  if (device === "midi") return Number.isInteger(e) && e >= 0 && e < 128 ? e : null;
  if (!e || typeof e !== "object" || !Number.isInteger(e.index) || e.index < 0 || e.index > 63) return null;
  if (e.type === "button" || e.type === "axisValue") return { type: e.type, index: e.index };
  if (e.type === "axis") return { type: "axis", index: e.index, dir: e.dir > 0 ? 1 : -1 };
  return null;
}

/** Merge stored data over the defaults, dropping anything malformed. */
export function sanitizeBindings(raw) {
  const out = defaultBindings();
  if (!raw || typeof raw !== "object") return out;
  for (const device of DEVICES) for (const kind of KINDS) {
    const stored = raw[device]?.[kind];
    if (!stored || typeof stored !== "object") continue;
    for (const action of actionsFor(kind)) {
      if (!Array.isArray(stored[action])) continue;
      out[device][kind][action] = stored[action].map((e) => cleanEntry(device, e)).filter((e) => e !== null).slice(0, 8);
    }
  }
  const off = Number(raw.inputOffsetMs);
  out.inputOffsetMs = Number.isFinite(off) ? Math.max(-500, Math.min(500, off)) : 0;
  return out;
}

export function createBindings({ storage = (() => { try { return globalThis.localStorage; } catch { return null; } })() } = {}) {
  let data;
  try { data = sanitizeBindings(JSON.parse(storage?.getItem(BINDINGS_KEY) || "null")); } catch { data = defaultBindings(); }
  const listeners = new Set();
  let pending = null; // { kind, action, resolve }

  const save = () => { try { storage?.setItem(BINDINGS_KEY, JSON.stringify(data)); } catch { /* private mode, quota */ } };
  const changed = () => { save(); for (const fn of [...listeners]) fn(data); };

  function same(device, a, b) {
    return device === "gamepad" ? bindingKey(a) === bindingKey(b) : a === b;
  }

  function assign(device, kind, action, entry) {
    const map = data[device][kind];
    for (const a of Object.keys(map)) map[a] = map[a].filter((e) => !same(device, e, entry)); // one owner per input
    map[action] = [entry];
  }

  return {
    get data() { return data; },
    /** { action: [entries] } for one device and part kind ("guitar" | "drums"). */
    get(device, kind) { return data[device][kind]; },
    get inputOffsetMs() { return data.inputOffsetMs; },
    setInputOffsetMs(ms) { data.inputOffsetMs = sanitizeBindings({ inputOffsetMs: ms }).inputOffsetMs; changed(); },
    set(device, kind, action, entries) {
      data[device][kind][action] = (entries || []).map((e) => cleanEntry(device, e)).filter((e) => e !== null);
      changed();
    },
    reset(device, kind) {
      if (!device) data = defaultBindings();
      else if (!kind) for (const k of KINDS) data[device][k] = clone(DEFAULTS[device][k]);
      else data[device][kind] = clone(DEFAULTS[device][kind]);
      changed();
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    /** Resolves with { device, entry } for the next press on any device, after binding it to `action`. */
    learn(kind, action) {
      if (pending) pending.resolve(null);
      return new Promise((resolve) => { pending = { kind, action, resolve }; });
    },
    cancelLearn() { if (pending) { pending.resolve(null); pending = null; } },
    get learning() { return pending ? { kind: pending.kind, action: pending.action } : null; },

    /** Sources call this with a raw press; true means the learner took it (do not play it). */
    offerRaw(raw) {
      if (!pending) return false;
      const { kind, action, resolve } = pending;
      let device, entry;
      if (raw.dev === "key") { device = "keyboard"; entry = raw.code; if (raw.code === "Escape") { pending = null; resolve(null); return true; } }
      else if (raw.dev === "pad") { device = "gamepad"; entry = cleanEntry("gamepad", raw); }
      else if (raw.dev === "midi") { device = "midi"; entry = raw.note; }
      entry = device ? cleanEntry(device, entry) : null;
      if (entry === null) return false;
      if (!actionsFor(kind).includes(action)) { pending = null; resolve(null); return true; }
      if (device === "gamepad" && action === "whammy" && entry.type === "axis") entry = { type: "axisValue", index: entry.index };
      pending = null;
      assign(device, kind, action, entry);
      changed();
      resolve({ device, entry });
      return true;
    },
  };
}
