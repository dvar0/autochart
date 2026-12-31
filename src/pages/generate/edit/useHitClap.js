import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { setHitClap } from "../../../highway/hitClap.js";
import { usePageKey } from "../../../hooks/useSpaceToPlay.js";

// The clap on every note while the song plays (see hitClap.js): on or
// off and how loud, one setting for every part, remembered.

const KEY = "autochart.edit.clap";

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY)) || {};
    return { on: saved.on === true, volume: saved.volume > 0 && saved.volume <= 1 ? saved.volume : 1 };
  } catch {
    return { on: false, volume: 1 };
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

// Behind an open sheet (More settings, Send feedback...) M does nothing. The
// small cards in the corner don't count.
const sheetOpen = () => Boolean(document.querySelector('[role="dialog"]:not(.nudge)'));

// The last one to set the claps is the one to take them away: switching tabs
// hands them from the editor to the stage and back.
let owner = null;

// `make`: this one's { times, loops } in chart seconds, remade as they change.
function useClaps({ active, disabled, make }) {
  const { on, volume } = useSyncExternalStore(subscribe, snapshot);
  const self = useRef(null);
  const clapping = active && on && !disabled;
  useEffect(() => {
    if (!clapping) return;
    owner = self;
    setHitClap({ ...make(), volume });
  }, [clapping, make, volume]);
  useEffect(() => (clapping ? () => {
    if (owner === self) setHitClap(null);
  } : undefined), [clapping]);
  return useMemo(() => ({
    on,
    volume,
    disabled,
    setVolume,
    toggle,
    // The M key.
    pressKey: () => {
      if (!disabled && !sheetOpen()) toggle();
    },
  }), [on, volume, disabled]);
}

// `active`: this part's editor is the open one. `notes`: anything with a
// tick; `loops`: { startTick, endTick }. `blocked`: no clap for now, the
// stage shows something else than these notes (compare, a chart being made).
export default function useHitClap({ active, tempoMap, notes, loops, blocked = false }) {
  const make = useCallback(() => {
    const seconds = (tick) => tempoMap.tickToSeconds(tick);
    return {
      times: (notes || []).map((note) => seconds(note.tick)),
      loops: loops.map((span) => ({ start: seconds(span.startTick), end: seconds(span.endTick) })),
    };
  }, [tempoMap, notes, loops]);
  return useClaps({ active: Boolean(active), disabled: !tempoMap || blocked, make });
}

// The same clap on the stage outside the editors, on the track it shows, with
// the M key. Vocals have no hits to clap on.
export function useStageClap({ active, track }) {
  const notes = track?.instrument === "vocals" ? null : track?.notes;
  const make = useCallback(() => ({ times: (notes || []).map((note) => note.time) }), [notes]);
  const clap = useClaps({ active, disabled: !notes?.length, make });
  usePageKey("m", active && !clap.disabled, clap.pressKey);
  return clap;
}
