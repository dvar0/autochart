// Web MIDI drums -> play actions. note-on with velocity > 0 becomes { action, value: velocity/127 }.
// Bindings are { action: [noteNumber, ...] } (all channels). Hi-hat pedal (44) is unbound: YARG's four-lane
// path ignores it. Needs Chromium's "midi" permission (see the Electron note in the play-mode report).
import { eventTime } from "./timestamp.js";

export const DEFAULT_MIDI = Object.freeze({
  drums: {
    kick: [35, 36], kick2: [], red: [38, 40, 37], yellowTom: [48, 50], blueTom: [45, 47], greenTom: [41, 43],
    yellowCymbal: [42, 46], blueCymbal: [51, 53, 59], greenCymbal: [49, 57, 52, 55],
    pause: [], restart: [],
  },
  guitar: {},
});

export function invertNotes(map) {
  const out = new Map();
  for (const [action, notes] of Object.entries(map || {})) for (const n of notes || []) {
    if (!out.has(n)) out.set(n, []);
    out.get(n).push(action);
  }
  return out;
}

/** Parse a raw MIDI message: note-on (velocity > 0) -> { note, velocity }, anything else -> null. */
export function parseNoteOn(data) {
  if (!data || data.length < 3) return null;
  if ((data[0] & 0xf0) !== 0x90 || data[2] === 0) return null;
  return { note: data[1], velocity: data[2] };
}

export function mapMidiMessage(data, timeStamp, lookup, now) {
  const m = parseNoteOn(data);
  if (!m) return [];
  const time = eventTime(timeStamp, now);
  return (lookup.get(m.note) || []).map((action) => ({ action, value: m.velocity / 127, time }));
}

export function createMidiSource({ nav = typeof navigator !== "undefined" ? navigator : null, getLookup, emit, offerRaw, now = () => performance.now() }) {
  let access = null;
  let running = false;
  const attached = new Set();
  const onMessage = (e) => {
    const m = parseNoteOn(e.data);
    if (!m) return;
    if (offerRaw && offerRaw({ dev: "midi", note: m.note })) return;
    for (const i of mapMidiMessage(e.data, e.timeStamp, getLookup(), now())) emit({ ...i, device: "midi" });
  };
  const attach = () => {
    if (!access) return;
    for (const input of access.inputs.values()) if (!attached.has(input)) { input.addEventListener("midimessage", onMessage); attached.add(input); }
  };
  return {
    get supported() { return Boolean(nav?.requestMIDIAccess); },
    /** Resolves { ok, error }. Never throws (permission denied, no support, insecure context). */
    async start() {
      running = true;
      if (!nav?.requestMIDIAccess) return { ok: false, error: "unsupported" };
      try {
        access = await nav.requestMIDIAccess({ sysex: false });
      } catch (err) {
        return { ok: false, error: err?.name || "denied" };
      }
      if (!running) return { ok: false, error: "stopped" };
      access.onstatechange = attach;
      attach();
      return { ok: true, inputs: [...access.inputs.values()].map((i) => i.name) };
    },
    stop() {
      running = false;
      for (const i of attached) i.removeEventListener?.("midimessage", onMessage);
      attached.clear();
      if (access) access.onstatechange = null;
      access = null;
    },
  };
}
