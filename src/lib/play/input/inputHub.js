/**
 * Input hub: keyboard + gamepad + MIDI drums behind one stream of { action, value, time, device }.
 * `time` is a performance.now() millisecond timestamp of when the input happened.
 *
 *   import { createInputHub } from "./input/inputHub.js";
 *   const hub = createInputHub({ bindings });          // bindings = createBindings() (default made if omitted)
 *   hub.start({ part: "guitar" });                     // "guitar" | "bass" | "drums"; keyboard + gamepad now,
 *                                                      // MIDI too for drums (async: resolves { midi: {ok,error} })
 *   hub.setPart("drums");                              // switch the binding set
 *   hub.subscribe(fn)  -> unsubscribe                  // fn(event) in arrival order
 *                                                      // (also gets the song controls, "pause" and "restart",
 *                                                      // which never reach drain/pump)
 *   hub.drain()        -> event[]                      // events since the last drain, sorted by time
 *   hub.pump(session, clock)  -> number                // drain and session.queueInput(action, value,
 *                                                      // clock.inputTimeAt(time)); returns events sent.
 *                                                      // Call once per frame BEFORE session.update(clock.frameTime()).
 *   hub.isDown(action)                                 // held state (digital actions), for UI feedback
 *   hub.learn(action) -> Promise<{device, entry}|null> // next press on any device is bound to `action`
 *   hub.cancelLearn()
 *   hub.stop()
 *   hub.capture = true|false                           // swallow bound keys (default true), see below
 *
 * Keyboard conflicts. Bound keys are captured on `window` in the capture phase and stopped
 * (stopImmediatePropagation + preventDefault), so the app's own shortcuts do not see them while the hub runs:
 * useSpaceToPlay (Space toggles playback), the edit workspace keys (Space, Tab, Esc, [ ], l, r, Delete, t, h,
 * s, q, = + -, ctrl+z/y), the take deck Enter/Escape, and the Settings/Start Esc handlers. Only start the hub
 * on the play screen and stop it when leaving. Keys with ctrl/meta/alt held and keys typed into inputs are never
 * taken. Escape is not bound by default so the screen can still close.
 */
import { createBindings } from "./bindings.js";
import { createKeyboardSource, invertBindings } from "./keyboard.js";
import { createGamepadSource } from "./gamepad.js";
import { createMidiSource, invertNotes } from "./midi.js";
import { bindingKind, isMenuAction } from "../actions.js";

export function createInputHub({ bindings = createBindings(), target = typeof window !== "undefined" ? window : null, nav = typeof navigator !== "undefined" ? navigator : null, now = () => performance.now() } = {}) {
  let part = "guitar";
  let running = false;
  let queue = [];
  const listeners = new Set();
  const down = new Map(); // action -> count of devices holding it
  const deviceDown = new Set();
  let keyLookup = new Map();
  let midiLookup = new Map();

  const kind = () => bindingKind(part);
  const rebuild = () => {
    keyLookup = invertBindings(bindings.get("keyboard", kind()));
    midiLookup = invertNotes(bindings.get("midi", kind()));
  };

  function emit(ev) {
    if (isMenuAction(ev.action)) {
      // Song controls: listeners act on the press; the session never sees them.
      for (const fn of [...listeners]) fn(ev);
      return;
    }
    const id = `${ev.device}|${ev.action}`;
    if (ev.action !== "whammy") {
      const was = deviceDown.has(id);
      if (ev.value > 0 && !was) { deviceDown.add(id); down.set(ev.action, (down.get(ev.action) || 0) + 1); }
      else if (ev.value === 0 && was) { deviceDown.delete(id); down.set(ev.action, Math.max(0, (down.get(ev.action) || 0) - 1)); }
    }
    queue.push(ev);
    for (const fn of [...listeners]) fn(ev);
  }

  const offerRaw = (raw) => bindings.offerRaw(raw);
  const keyboard = target ? createKeyboardSource({ target, getLookup: () => keyLookup, emit, offerRaw, capture: () => hub.capture, now }) : null;
  const gamepad = createGamepadSource({ nav, getBindings: () => bindings.get("gamepad", kind()), emit, offerRaw, now });
  const midi = createMidiSource({ nav, getLookup: () => midiLookup, emit, offerRaw, now });
  let offChange = null;

  const hub = {
    capture: true,
    get part() { return part; },
    get running() { return running; },
    get bindings() { return bindings; },
    async start({ part: p = part } = {}) {
      if (running) this.stop();
      part = p;
      running = true;
      rebuild();
      offChange = bindings.onChange(rebuild);
      keyboard?.start();
      gamepad.start();
      const result = {};
      if (kind() === "drums") result.midi = await midi.start();
      return result;
    },
    async setPart(p) {
      const wasDrums = kind() === "drums";
      part = p;
      rebuild();
      if (!running) return {};
      if (kind() === "drums" && !wasDrums) return { midi: await midi.start() };
      if (kind() !== "drums" && wasDrums) midi.stop();
      return {};
    },
    stop() {
      running = false;
      keyboard?.stop();
      gamepad.stop();
      midi.stop();
      offChange?.(); offChange = null;
      queue = []; down.clear(); deviceDown.clear();
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    drain() {
      const out = queue;
      queue = [];
      return out.sort((a, b) => a.time - b.time); // stable: equal times keep arrival order
    },
    pump(session, clock) {
      const batch = hub.drain();
      for (const ev of batch) session.queueInput(ev.action, ev.value, clock.inputTimeAt(ev.time));
      return batch.length;
    },
    isDown(action) { return (down.get(action) || 0) > 0; },
    learn(action) { return bindings.learn(kind(), action); },
    cancelLearn() { bindings.cancelLearn(); },
    _emit: emit,
  };
  return hub;
}
