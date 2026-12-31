import { useEffect, useMemo, useSyncExternalStore } from "react";
import { setHitClap } from "../../../highway/hitClap.js";

// The editors' clap on every note while the song plays (see hitClap.js): on or
// off and how loud, one setting for every part, remembered.

const KEY = "autochart.edit.clap";

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY)) || {};
    return { on: saved.on === true, volume: saved.volume > 0 && saved.volume <= 1 ? saved.volume : 0.6 };
  } catch {
    return { on: false, volume: 0.6 };
  }
}

let current = null;
const listeners = new Set();
const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => (current ||= read());

function change(patch) {
  current = { ...snapshot(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Remembering is a convenience.
  }
  for (const listener of listeners) listener();
}

const setVolume = (volume) => change({ volume });
const toggle = () => change({ on: !snapshot().on });

// `active`: this part's editor is the open one. `notes`: anything with a
// tick; `loops`: { startTick, endTick }. `blocked`: no clap for now (compare
// shows several charts, each with its own notes).
export default function useHitClap({ active, tempoMap, notes, loops, blocked = false }) {
  const { on, volume } = useSyncExternalStore(subscribe, snapshot);
  const clapping = Boolean(active && on && tempoMap && !blocked);
  useEffect(() => {
    if (!clapping) return;
    const seconds = (tick) => tempoMap.tickToSeconds(tick);
    setHitClap({
      times: (notes || []).map((note) => seconds(note.tick)),
      loops: loops.map((span) => ({ start: seconds(span.startTick), end: seconds(span.endTick) })),
      volume,
    });
  }, [clapping, tempoMap, notes, loops, volume]);
  useEffect(() => (clapping ? () => setHitClap(null) : undefined), [clapping]);
  const disabled = !tempoMap || blocked;
  return useMemo(() => ({ on, volume, disabled, setVolume, toggle }), [on, volume, disabled]);
}
