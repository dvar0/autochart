// Editing notes on the stage (the Edit tabs), as on the roll. While the song
// is paused the pointer shows the note a click adds there, on the grid; a
// click on a note picks it (again, unpicks it), a drag moves it, a
// right-click removes it. A click
// on an empty spot clears the selection when there is one, else adds a note.
// The empty space beside the board is the bar's zone (a kick on drums, an
// open note on guitar): the ghost, a click, a pick, a drag and a right-click
// there are the bar's, at the depth of the pointer. Ctrl+click does the same
// anywhere, and inside the lanes the bar is picked, moved and removed with
// Ctrl held, so a click on a pad over it adds the pad. The wheel steps through the song on
// the same grid.
//
// The editor says what that means for its notes:
//   lanes      lanes on the board (4 for drums, 5 for guitar)
//   barLane    the lane Ctrl+click adds ("kick" or "open")
//   tempoMap, resolution, snap ("1/16", "off")
//   selected   whether anything is selected
//   ghost(tick, lane, mods)            the note to draw for an add, or null
//   add(tick, lane, mods)
//   picked(found)                      whether that note is picked
//   pick(found, mode)                  mode: "toggle", "only", "keep" or
//                                      "click" ("keep" picks it unless it's
//                                      picked; "click", for a note picked
//                                      before the press, unpicks it if it's
//                                      the only one, else picks it alone)
//   moveGhost(found, dTick, dLane)     the note to draw while dragging
//   move(found, dTick, dLane)
//   erase(found)
//   clear()
// `found` is the stage's { time, lane } for a note.
import { useEffect, useRef } from "react";

const DRAG_PX = 4;
// How far past the strike line (toward the viewer) and how far toward the
// horizon a note can still be placed, as depth.
const NEAR = -0.06;
const FAR = 0.92;
// How far inside the board's edge still counts as beside it (in lanes), so
// the side rails belong to the bar's zone.
const RAIL = 0.04;

function gridTicks(resolution, snap) {
  const den = Number(String(snap || "").split("/")[1]);
  return den > 0 ? (resolution * 4) / den : 0;
}

// The grid the wheel steps by: never finer than 1/32.
const wheelGrid = (snap) => (!snap || snap === "off" || gridDenominator(snap) > 32 ? "1/32" : snap);
const gridDenominator = (snap) => Number(String(snap || "").split("/")[1]) || 0;

const modsOf = (e) => ({ bar: Boolean(e.ctrlKey || e.metaKey), other: Boolean(e.altKey), shift: Boolean(e.shiftKey) });

const ghostKey = (note) => (note ? `${note.time}|${note.frets?.join(",")}|${note.cymbals?.join(",")}|${note.kick ? 1 : 0}${note.doubleKick ? 1 : 0}${note.open ? 1 : 0}` : "");

export default function useStagePlacing(highwayRef, active, options) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const h = highwayRef.current;
    if (!active || !h?.getCanvas) return undefined;
    h.setWheelSnap?.(wheelGrid(optionsRef.current.snap));
    const stage = h.getCanvas()?.parentElement;
    if (!stage) return undefined;

    let shown = "";
    let last = null;
    let drag = null;
    const canvasOf = () => highwayRef.current?.getCanvas?.();
    const showGhost = (note) => {
      const key = ghostKey(note);
      if (key === shown) return;
      shown = key;
      highwayRef.current?.setGhost?.(note || null);
    };
    const setCursor = (value) => {
      const canvas = canvasOf();
      if (canvas && canvas.style.cursor !== value) canvas.style.cursor = value;
    };
    // The grid spot under a pointer: { tick, lane, laneAt, side }, or null
    // where the board isn't (above its far end, below the strike line).
    // `side`: beside the board, where the lane is the bar's.
    const spotAt = (x, y, bar) => {
      const o = optionsRef.current;
      const point = highwayRef.current?.pointAt?.(x, y);
      if (!point || !o.tempoMap) return null;
      if (point.d < NEAR || point.d > FAR) return null;
      const side = point.lane < RAIL || point.lane > o.lanes - RAIL;
      const raw = o.tempoMap.secondsToTick(Math.max(0, point.time));
      const step = gridTicks(o.resolution, o.snap);
      const tick = Math.max(0, step ? Math.round(raw / step) * step : Math.round(raw));
      const laneAt = Math.min(o.lanes - 1, Math.floor(point.lane));
      return { tick, lane: bar || side ? o.barLane : laneAt, laneAt, side };
    };
    const playing = () => Boolean(highwayRef.current?.isPlaying?.());
    // The note under a point; the bar with Ctrl held or from beside the board.
    // On a grid finer than 1/32 a note only counts when the pointer's grid
    // spot is its own (`placing`), so a spot just behind it takes a new note;
    // erasing takes whatever is under the pointer.
    const noteUnder = (x, y, mods, placing = true) => {
      const h = highwayRef.current;
      const o0 = optionsRef.current;
      let accept = null;
      if (placing && gridDenominator(o0.snap) > 32) {
        const at = spotAt(x, y, false);
        if (at) {
          const step = gridTicks(o0.resolution, o0.snap);
          accept = (time) => Math.max(0, Math.round(o0.tempoMap.secondsToTick(time) / step) * step) === at.tick;
        }
      }
      const found = h?.noteAt?.(x, y, null, accept);
      if (found && (found.lane !== optionsRef.current.barLane || mods.bar)) return found;
      const spot = spotAt(x, y, false);
      if (!spot?.side) return null;
      const o = optionsRef.current;
      const point = h.pointAt(x, y);
      const step = gridTicks(o.resolution, o.snap) || o.resolution / 8;
      const half = Math.abs(o.tempoMap.tickToSeconds(spot.tick + step / 2) - o.tempoMap.tickToSeconds(spot.tick));
      return h.noteAt(x, y, { time: point.time, tol: Math.max(half, 0.015) }, accept);
    };

    const hover = (x, y, mods) => {
      if (playing()) {
        showGhost(null);
        setCursor("");
        return;
      }
      const o = optionsRef.current;
      if (drag?.moving) {
        const spot = spotAt(x, y, false);
        // A pad dragged off the board has nowhere to go; a bar slides on.
        if (!spot || (spot.side && typeof drag.found.lane === "number")) {
          showGhost(null);
          return;
        }
        const dTick = spot.tick - drag.spot.tick;
        const dLane = typeof drag.found.lane === "number" ? spot.laneAt - drag.spot.laneAt : 0;
        drag.delta = { dTick, dLane };
        showGhost(o.moveGhost(drag.found, dTick, dLane));
        return;
      }
      if (noteUnder(x, y, mods)) {
        showGhost(null);
        setCursor("pointer");
        return;
      }
      const spot = spotAt(x, y, mods.bar);
      showGhost(spot && !o.selected ? o.ghost(spot.tick, spot.lane, mods) : null);
      setCursor(spot ? "crosshair" : "");
    };

    const onMove = (e) => {
      if (e.target !== canvasOf()) {
        if (!drag) showGhost(null);
        return;
      }
      last = { x: e.clientX, y: e.clientY, mods: modsOf(e) };
      if (drag && !drag.moving && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) >= DRAG_PX) drag.moving = true;
      hover(e.clientX, e.clientY, last.mods);
    };
    const onDown = (e) => {
      const canvas = canvasOf();
      if (e.target !== canvas || e.button !== 0) return;
      const o = optionsRef.current;
      const mods = modsOf(e);
      const found = noteUnder(e.clientX, e.clientY, mods);
      if (found) {
        const wasPicked = Boolean(o.picked?.(found));
        if (mods.shift) {
          o.pick(found, "toggle");
          return;
        }
        const spot = playing() ? null : spotAt(e.clientX, e.clientY, false);
        // Nothing to drag: the press is the click.
        if (!spot) {
          o.pick(found, wasPicked ? "click" : "keep");
          return;
        }
        o.pick(found, "keep");
        drag = { found, spot, wasPicked, x: e.clientX, y: e.clientY, moving: false, delta: null, pointer: e.pointerId };
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch {
          // Capture only keeps the drag going off the canvas.
        }
        return;
      }
      const spot = playing() ? null : spotAt(e.clientX, e.clientY, mods.bar);
      if (o.selected) {
        if (!mods.shift) o.clear();
      } else if (spot) {
        // The new note sits under the pointer now; the next move shows more.
        o.add(spot.tick, spot.lane, mods);
        showGhost(null);
      }
    };
    const onUp = (e) => {
      if (!drag || e.pointerId !== drag.pointer) return;
      const done = drag;
      drag = null;
      try {
        canvasOf()?.releasePointerCapture(e.pointerId);
      } catch {
        // Already released.
      }
      const o = optionsRef.current;
      if (done.moving) {
        if (done.delta && (done.delta.dTick || done.delta.dLane)) o.move(done.found, done.delta.dTick, done.delta.dLane);
      } else if (e.type !== "pointercancel") o.pick(done.found, done.wasPicked ? "click" : "only");
      showGhost(null);
    };
    const onMenu = (e) => {
      if (e.target !== canvasOf()) return;
      e.preventDefault();
      if (playing()) return;
      const found = noteUnder(e.clientX, e.clientY, modsOf(e), false);
      if (!found) return;
      optionsRef.current.erase(found);
      showGhost(null);
    };
    const onLeave = () => {
      last = null;
      if (!drag) showGhost(null);
      setCursor("");
    };
    // The wheel moved the stage under a still pointer; Ctrl or Alt changed
    // what a click adds.
    const onWheel = () => requestAnimationFrame(() => {
      if (last) hover(last.x, last.y, last.mods);
    });
    const onKey = (e) => {
      if (!last || !["Control", "Meta", "Alt", "Shift"].includes(e.key)) return;
      last = { ...last, mods: modsOf(e) };
      hover(last.x, last.y, last.mods);
    };

    stage.addEventListener("pointermove", onMove);
    stage.addEventListener("pointerdown", onDown);
    stage.addEventListener("pointerup", onUp);
    stage.addEventListener("pointercancel", onUp);
    stage.addEventListener("contextmenu", onMenu);
    stage.addEventListener("pointerleave", onLeave);
    stage.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    return () => {
      stage.removeEventListener("pointermove", onMove);
      stage.removeEventListener("pointerdown", onDown);
      stage.removeEventListener("pointerup", onUp);
      stage.removeEventListener("pointercancel", onUp);
      stage.removeEventListener("contextmenu", onMenu);
      stage.removeEventListener("pointerleave", onLeave);
      stage.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      highwayRef.current?.setGhost?.(null);
      highwayRef.current?.setWheelSnap?.(null);
      const canvas = canvasOf();
      if (canvas) canvas.style.cursor = "";
    };
  }, [active, highwayRef]);

  // The wheel follows the grid as it changes.
  const snap = options.snap;
  useEffect(() => {
    if (!active) return;
    highwayRef.current?.setWheelSnap?.(wheelGrid(snap));
  }, [active, snap, highwayRef]);
}
