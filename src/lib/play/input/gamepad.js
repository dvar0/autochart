// Gamepad -> play actions. Polled (there are no gamepad events for button changes). Pure `mapGamepadPoll`
// compares a snapshot with the previous one. Bindings are { action: [ {type:"button", index} |
// {type:"axis", index, dir:1|-1} | {type:"axisValue", index, rest?} ] }.
import { eventTime } from "./timestamp.js";

// Xbox-style layout (standard mapping): A green, B red, Y yellow, X blue, LB orange, dpad up/down strum,
// Back star power, right stick X whammy (axis 2 of the guitar-hero-style pads; axis 2 is also right stick X).
export const DEFAULT_GAMEPAD = Object.freeze({
  guitar: {
    green: [{ type: "button", index: 0 }], red: [{ type: "button", index: 1 }],
    yellow: [{ type: "button", index: 3 }], blue: [{ type: "button", index: 2 }], orange: [{ type: "button", index: 4 }],
    strumUp: [{ type: "button", index: 12 }], strumDown: [{ type: "button", index: 13 }],
    starPower: [{ type: "button", index: 8 }], whammy: [{ type: "axisValue", index: 2 }],
    pause: [{ type: "button", index: 9 }], restart: [],
  },
  drums: {
    kick: [{ type: "button", index: 7 }], kick2: [], red: [{ type: "button", index: 1 }],
    yellowTom: [{ type: "button", index: 3 }], blueTom: [{ type: "button", index: 2 }], greenTom: [{ type: "button", index: 0 }],
    yellowCymbal: [{ type: "button", index: 5 }], blueCymbal: [{ type: "button", index: 4 }], greenCymbal: [{ type: "button", index: 6 }],
    pause: [{ type: "button", index: 9 }], restart: [],
  },
});

const AXIS_ON = 0.5;
const WHAMMY_STEP = 0.02;

export function bindingKey(b) {
  return b.type === "axis" ? `axis:${b.index}:${b.dir > 0 ? 1 : -1}` : `${b.type}:${b.index}`;
}

function readInput(b, snap) {
  if (b.type === "button") {
    const x = snap.buttons?.[b.index];
    return x ? Boolean(x.pressed) || x.value > 0.5 : false;
  }
  const v = snap.axes?.[b.index] ?? 0;
  return b.type === "axis" ? v * (b.dir > 0 ? 1 : -1) > AXIS_ON : v;
}

/**
 * @param {{buttons:{pressed:boolean,value:number}[], axes:number[], timestamp:number}} snap
 * @param {object} state  per-pad state, mutated: { down: Map, whammy: Map }
 * @param {object} bindings  { action: [binding] }
 * @returns {{action:string,value:number,time:number}[]} frets, strums, starPower, then whammy
 */
export function mapGamepadPoll(snap, state, bindings, now) {
  state.down ||= new Map();
  state.whammy ||= new Map();
  const time = eventTime(snap.timestamp, now);
  const order = ["green", "red", "yellow", "blue", "orange", "strumUp", "strumDown", "starPower"];
  const actions = Object.keys(bindings);
  const sorted = [...order.filter((a) => actions.includes(a)), ...actions.filter((a) => !order.includes(a) && a !== "whammy")];
  const out = [];
  for (const action of sorted) {
    for (const b of bindings[action] || []) {
      if (b.type === "axisValue") continue;
      const key = `${action}|${bindingKey(b)}`;
      const on = Boolean(readInput(b, snap));
      if (on !== Boolean(state.down.get(key))) {
        state.down.set(key, on);
        out.push({ action, value: on ? 1 : 0, time });
      }
    }
  }
  for (const b of bindings.whammy || []) {
    if (b.type !== "axisValue") continue;
    const raw = snap.axes?.[b.index];
    if (raw === undefined) continue;
    const key = bindingKey(b);
    if (state.whammy.get(`rest:${key}`) === undefined) state.whammy.set(`rest:${key}`, b.rest ?? raw);
    const rest = state.whammy.get(`rest:${key}`);
    // 0 at rest, 1 fully pushed, whichever way the axis moves from its rest value
    const span = rest > 0 ? rest + 1 : 1 - rest;
    const v = Math.min(1, Math.max(0, Math.abs(raw - rest) / (span || 1)));
    const last = state.whammy.get(key) ?? 0;
    if (Math.abs(v - last) >= WHAMMY_STEP || (v === 0 && last !== 0)) {
      state.whammy.set(key, v);
      out.push({ action: "whammy", value: v, time });
    }
  }
  return out;
}

/** The first pressed input on a snapshot, as a learnable binding (new presses only, via `prevDown`). */
export function firstPress(snap, prev) {
  for (let i = 0; i < (snap.buttons?.length || 0); i++) {
    const on = readInput({ type: "button", index: i }, snap);
    if (on && !prev?.buttons?.[i]) return { type: "button", index: i };
  }
  for (let i = 0; i < (snap.axes?.length || 0); i++) {
    const v = snap.axes[i];
    if (Math.abs(v) > 0.8 && Math.abs(prev?.axes?.[i] ?? 0) <= 0.8) return { type: "axis", index: i, dir: v > 0 ? 1 : -1 };
  }
  return null;
}

/**
 * Polls `navigator.getGamepads()` on rAF plus a 4 ms timer (rAF stops in background windows and runs at the
 * display rate otherwise; the timer keeps latency low).
 */
export function createGamepadSource({ nav = typeof navigator !== "undefined" ? navigator : null, getBindings, emit, offerRaw, now = () => performance.now(), raf = globalThis.requestAnimationFrame?.bind(globalThis), caf = globalThis.cancelAnimationFrame?.bind(globalThis) }) {
  const states = new Map(); // pad index -> mapping state
  const prevSnaps = new Map();
  let timer = null;
  let rafId = null;
  let running = false;
  const poll = () => {
    const pads = nav?.getGamepads ? nav.getGamepads() : [];
    const t = now();
    for (const pad of pads || []) {
      if (!pad || !pad.connected) continue;
      const snap = { buttons: pad.buttons.map((b) => ({ pressed: b.pressed, value: b.value })), axes: [...pad.axes], timestamp: pad.timestamp };
      const prev = prevSnaps.get(pad.index);
      prevSnaps.set(pad.index, { buttons: snap.buttons.map((b) => b.pressed), axes: snap.axes });
      if (offerRaw) {
        const fp = firstPress(snap, prev);
        if (fp && offerRaw({ dev: "pad", ...fp })) continue;
      }
      let st = states.get(pad.index);
      if (!st) states.set(pad.index, (st = {}));
      for (const i of mapGamepadPoll(snap, st, getBindings(), t)) emit({ ...i, device: "gamepad" });
    }
  };
  const loop = () => { if (!running) return; poll(); rafId = raf ? raf(loop) : null; };
  return {
    poll,
    start() {
      if (running) return;
      running = true;
      timer = setInterval(poll, 4);
      if (raf) rafId = raf(loop);
    },
    stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
      if (rafId !== null && caf) caf(rafId);
      rafId = null;
      states.clear(); prevSnaps.clear();
    },
  };
}
