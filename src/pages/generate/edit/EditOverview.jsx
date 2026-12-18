import { useEffect, useRef, useState } from "react";
import { FRET_COLORS } from "../../../data/notePalette.js";
import { barEndTick, regionsCover, regionsOverlap } from "./editRegions.js";
import { fmtTime } from "../useGenerateProject.js";

// The whole song in two bands that share one playhead. The top band is the
// song's sections: clicking one hands it to the screen (which picks or unpicks
// it and shows it on the roll). The bottom band is the timeline: each bar's
// note count, brackets around what the roll is showing, and the playhead's
// handle; clicking or dragging anywhere on it moves the playhead there. The
// playhead can be grabbed from either band. On the timeline, section starts
// are magnetic: within a few pixels of one the playhead lands exactly on it,
// and dragging further lets go (Alt turns the magnet off). It is drawn as one shape (the
// outlines of line and handle first, then both fills) so it reads and moves
// as a single object.
// While an area is dragged on the roll it follows live: `lifted` is the area
// being moved or stretched, `origin` where a moved one started. Loops show as
// brackets along the timeline's foot; the one playing is solid.

function barProfile(doc, bars) {
  const out = bars.map(() => ({ count: 0, lanes: [0, 0, 0, 0, 0], open: 0 }));
  if (!doc) return out;
  let index = 0;
  for (const note of doc.notes) {
    while (index + 1 < bars.length && bars[index + 1] <= note.tick) index += 1;
    const bar = out[index];
    if (!bar) continue;
    bar.count += 1;
    if (note.open) bar.open += 1;
    for (const lane of note.lanes) bar.lanes[lane] += 1;
  }
  return out;
}

// How close (in px) the pointer must be to a section start to snap to it.
const SNAP_PX = 8;

export default function EditOverview({ doc, bars, sections, regions, lifted = null, origin = null, pending, loops = [], activeLoop = -1, view, playheadTick, endTick, onScrub, onSection, laneColors = FRET_COLORS, openColor = "#a66be3", variant = "editor", range = null, onRangeChange = null, quietSections = false, timeTicks = null, formatTick = null, beatTicks = null, scrubLabel = "", formatScrubValue = null }) {
  const canvasRef = useRef(null);
  const trackRef = useRef(null);
  const scrubRef = useRef(null);
  const scrubRowRef = useRef(null);
  const rowScrubRef = useRef(null);
  const dragRef = useRef(null);
  const [hover, setHover] = useState(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [mapWidth, setMapWidth] = useState(0);
  const total = Math.max(1, endTick);
  const pct = (tick) => `${(Math.max(0, Math.min(total, tick)) / total) * 100}%`;
  const span = (a, b) => ({ left: pct(a), width: `${(Math.max(0, Math.min(total, b) - Math.max(0, a)) / total) * 100}%` });
  const rangeMode = variant === "range";

  useEffect(() => {
    const canvas = canvasRef.current;
    const track = trackRef.current;
    if (!canvas || !track) return undefined;
    const paint = () => {
      const w = track.clientWidth;
      const h = track.clientHeight;
      setMapWidth(w);
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const profile = barProfile(doc, bars);
      const max = Math.max(4, ...profile.map((bar) => bar.count));
      const maxH = h - 8;
      profile.forEach((bar, index) => {
        if (!bar.count) return;
        const x = (bars[index] / total) * w;
        const bw = Math.max(1, ((barEndTick(bars, index) - bars[index]) / total) * w - 1);
        const bh = Math.max(3, (bar.count / max) * maxH);
        let lane = 0;
        for (let i = 1; i < 5; i += 1) if (bar.lanes[i] > bar.lanes[lane]) lane = i;
        ctx.fillStyle = bar.open > bar.lanes[lane] ? openColor : laneColors[lane];
        ctx.beginPath();
        ctx.roundRect(x, h - 3 - bh, bw, bh, Math.min(2, bw / 2));
        ctx.fill();
      });
    };
    paint();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(paint);
    observer?.observe(track);
    return () => observer?.disconnect();
  }, [doc, bars, total, laneColors, openColor]);

  const tickAt = (e) => {
    const rect = trackRef.current.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * total;
  };

  // The pointer's spot on the timeline, pulled onto a nearby section start.
  const snapAt = (e) => {
    const tick = tickAt(e);
    if (e.altKey) return { tick, section: null };
    const pxPerTick = trackRef.current.clientWidth / total;
    let best = null;
    for (const section of sections) {
      const dist = Math.abs(section.startTick - tick) * pxPerTick;
      if (dist <= SNAP_PX && (!best || dist < best.dist)) best = { dist, section };
    }
    return best ? { tick: best.section.startTick, section: best.section } : { tick, section: null };
  };

  // Scrubbing: the playhead follows the pointer until it lets go. Moves are
  // batched per frame so a fast drag doesn't seek more than the screen draws.
  const startScrub = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const spot = snapAt(e);
    scrubRef.current = { tick: spot.tick, frame: 0 };
    setHover(spot);
    setScrubbing(true);
    onScrub?.(scrubRef.current.tick, "start");
  };
  const moveScrub = (e) => {
    const spot = snapAt(e);
    setHover(spot);
    const scrub = scrubRef.current;
    if (!scrub) return;
    scrub.tick = spot.tick;
    if (scrub.frame) return;
    scrub.frame = requestAnimationFrame(() => {
      scrub.frame = 0;
      if (scrubRef.current === scrub) onScrub?.(scrub.tick, "move");
    });
  };
  const endScrub = () => {
    const scrub = scrubRef.current;
    if (!scrub) return;
    if (scrub.frame) cancelAnimationFrame(scrub.frame);
    scrubRef.current = null;
    setScrubbing(false);
    onScrub?.(scrub.tick, "end");
  };
  const scrubHandlers = { onPointerDown: startScrub, onPointerMove: moveScrub, onPointerUp: endScrub, onPointerCancel: endScrub };

  // Range mode (the video sheet's song map): the top row is the playhead's
  // own slider; the strip below draws the range, drags its grips to resize,
  // drags inside it to move, or clicks to move the playhead. The parent snaps
  // edges to beats and follows the playhead.
  const startRowScrub = (e) => {
    if (e.button !== 0 || !scrubRowRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    scrubRowRef.current.focus?.({ preventScroll: true });
    try {
      scrubRowRef.current.setPointerCapture(e.pointerId);
    } catch {
      // capture is a nicety
    }
    const rect = scrubRowRef.current.getBoundingClientRect();
    const tick = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))) * total;
    rowScrubRef.current = { pointerId: e.pointerId, tick, frame: 0 };
    setScrubbing(true);
    onScrub?.(tick, "start");
  };
  const moveRowScrub = (e) => {
    const active = rowScrubRef.current;
    if (!active || !scrubRowRef.current) return;
    const rect = scrubRowRef.current.getBoundingClientRect();
    const tick = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))) * total;
    active.tick = tick;
    if (active.frame) return;
    active.frame = requestAnimationFrame(() => {
      active.frame = 0;
      if (rowScrubRef.current === active) onScrub?.(active.tick, "move");
    });
  };
  const endRowScrub = (e) => {
    const active = rowScrubRef.current;
    if (!active) return;
    if (active.frame) cancelAnimationFrame(active.frame);
    rowScrubRef.current = null;
    try {
      scrubRowRef.current?.releasePointerCapture?.(e.pointerId);
    } catch {
      // already released
    }
    setScrubbing(false);
    onScrub?.(active.tick, "end");
  };
  const onRowKeyDown = (e) => {
    const key = e.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    e.preventDefault();
    e.stopPropagation();
    const current = playheadTick ?? 0;
    let next = current;
    if (key === "Home") next = range?.startTick ?? 0;
    else if (key === "End") next = range?.endTick ?? total;
    else if (key === "ArrowRight") {
      const grid = beatTicks?.length ? beatTicks : [0, total];
      const found = grid.find((tick) => tick > current + 1e-4);
      next = found != null ? found : total;
    } else {
      const grid = beatTicks?.length ? beatTicks : [0, total];
      let found = null;
      for (let i = grid.length - 1; i >= 0; i -= 1) {
        if (grid[i] < current - 1e-4) {
          found = grid[i];
          break;
        }
      }
      next = found != null ? found : 0;
    }
    onScrub?.(Math.max(0, Math.min(total, next)), "end");
  };

  const startRangeDrag = (e, kind) => {
    if (e.button !== 0 || !trackRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = trackRef.current.getBoundingClientRect();
    const tickAtX = (clientX) => Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * total;
    const startTick = range?.startTick ?? 0;
    const endTick = range?.endTick ?? total;
    const grabTick = tickAtX(e.clientX);
    const drag = {
      kind,
      startTick0: startTick,
      endTick0: endTick,
      downX: e.clientX,
      downTick: grabTick,
      grabOffset: grabTick - startTick,
      moved: false,
      last: { startTick, endTick },
    };
    dragRef.current = drag;
    setScrubbing(true);
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      dragRef.current = null;
      setScrubbing(false);
      setHover(null);
    };
    const apply = (next, phase, ev, edge) => {
      drag.last = next;
      const meta = { phase, kind, altKey: Boolean(ev?.altKey) };
      if (edge) meta.edge = edge;
      onRangeChange?.(next, meta);
    };
    const onMove = (ev) => {
      if (dragRef.current !== drag) return;
      const tick = tickAtX(ev.clientX);
      const real = drag.moved || Math.abs(ev.clientX - drag.downX) >= 3;
      if (!real) return;
      drag.moved = true;
      if (kind === "draw") {
        const edge = tick >= drag.downTick ? "end" : "start";
        apply({ startTick: Math.min(drag.downTick, tick), endTick: Math.max(drag.downTick, tick) }, "move", ev, edge);
      } else if (kind === "move") {
        const spanTicks = drag.endTick0 - drag.startTick0;
        const nextStart = Math.max(0, Math.min(total - spanTicks, tick - drag.grabOffset));
        apply({ startTick: nextStart, endTick: nextStart + spanTicks }, "move", ev);
      } else if (kind === "resize-start") {
        apply({ startTick: Math.min(tick, drag.endTick0), endTick: drag.endTick0 }, "move", ev);
      } else if (kind === "resize-end") {
        apply({ startTick: drag.startTick0, endTick: Math.max(tick, drag.startTick0) }, "move", ev);
      }
    };
    const finish = (ev) => {
      cleanup();
      if (!drag.moved) {
        if (kind === "draw" || kind === "move") {
          onScrub?.(Math.max(0, Math.min(total, drag.downTick)), "end");
        }
        return;
      }
      apply(drag.last, "end", ev);
    };
    const onUp = (ev) => finish(ev);
    const onCancel = (ev) => finish(ev);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const startTrackPointer = (e) => {
    if (!rangeMode) return startScrub(e);
    if (e.button !== 0 || !trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const tick = tickAt(e);
    const startTick = range?.startTick ?? 0;
    const endTick = range?.endTick ?? total;
    const xOf = (value) => rect.left + (Math.max(0, Math.min(total, value)) / total) * rect.width;
    const grabPx = 9;
    if (range && Math.abs(e.clientX - xOf(startTick)) <= grabPx) return startRangeDrag(e, "resize-start");
    if (range && Math.abs(e.clientX - xOf(endTick)) <= grabPx) return startRangeDrag(e, "resize-end");
    if (range && tick > startTick && tick < endTick) return startRangeDrag(e, "move");
    return startRangeDrag(e, "draw");
  };

  const onSectionDown = (e) => {
    if (e.button !== 0) return;
    const section = sections.find((s) => { const t = tickAt(e); return t >= s.startTick && t < s.endTick; });
    if (section) onSection?.(section, e);
  };

  const hoverTick = hover?.tick ?? null;
  const hoverSeconds = hoverTick != null && doc ? doc.tempoMap.tickToSeconds(hoverTick) : null;
  const hoverPct = hoverTick != null ? (hoverTick / total) * 100 : 0;

  const rangeOverlaps = (section) => Boolean(range)
    && section.endTick > range.startTick + 1e-4
    && section.startTick < range.endTick - 1e-4;

  const headTick = Math.max(0, Math.min(total, playheadTick ?? 0));
  const headX = mapWidth ? (headTick / total) * mapWidth : 0;
  const scrubTicks = rangeMode && timeTicks?.length ? timeTicks : [];

  return (
    <div className={"song-map" + (rangeMode ? " video-map" : "") + (scrubbing ? " scrubbing" : "")}>
      {rangeMode && (
        <div
          className="video-scrub"
          ref={scrubRowRef}
          role="slider"
          tabIndex={0}
          aria-label={scrubLabel}
          aria-valuemin={0}
          aria-valuemax={Math.round(total * 1000) / 1000}
          aria-valuenow={Math.round(headTick * 1000) / 1000}
          aria-valuetext={formatScrubValue ? formatScrubValue(headTick) : fmtTime(headTick)}
          onPointerDown={startRowScrub}
          onPointerMove={moveRowScrub}
          onPointerUp={endRowScrub}
          onPointerCancel={endRowScrub}
          onKeyDown={onRowKeyDown}
        >
          <span className="video-scrub-labels" aria-hidden="true">
            {scrubTicks.map((tick, index) => {
              const clamped = Math.max(0, Math.min(total, tick));
              const label = formatTick ? formatTick(tick) : fmtTime(tick);
              const isStart = index === 0 && clamped <= 1e-4;
              const isEnd = !isStart && tick >= total - 1e-4;
              const widthPx = label.length * 6.7;
              const xPx = mapWidth ? (clamped / total) * mapWidth : 0;
              const leftPx = isStart ? 12 : isEnd ? mapWidth - 12 - widthPx : xPx - widthPx / 2;
              const hidden = mapWidth > 0 && leftPx < headX + 10 && leftPx + widthPx > headX - 10;
              return (
                <span
                  key={`l${index}`}
                  className={"video-scrub-label" + (isStart ? " is-start" : "") + (isEnd ? " is-end" : "")}
                  style={{
                    ...(isStart || isEnd ? {} : { left: pct(tick) }),
                    opacity: hidden ? 0 : 1,
                  }}
                >
                  {label}
                </span>
              );
            })}
            {scrubTicks.map((tick, index) => (
              <i key={`m${index}`} className="video-scrub-mark" style={{ left: pct(tick) }} />
            ))}
          </span>
          <span className="video-playhead-handle" style={{ left: pct(headTick) }} aria-hidden="true">
            <svg viewBox="0 0 16 24" width="16" height="24">
              <rect className="vp-edge vp-head" x="2" y="3" width="12" height="18" rx="6" />
              <rect className="vp-fill vp-head" x="2" y="3" width="12" height="18" rx="6" />
              <path className="vp-grip vp-head" d="M5.5 9.5h5M5.5 12h5M5.5 14.5h5" />
            </svg>
          </span>
        </div>
      )}
      <div className="map-sections" onPointerDown={onSectionDown}>
        {sections.map((section) => {
          const selected = quietSections ? rangeOverlaps(section) : regionsCover(regions, section);
          return (
            <span
              key={section.id}
              className={"strip-section" + (quietSections ? " quiet" : "") + (selected ? " selected" : "")}
              style={quietSections
                ? span(section.startTick, section.endTick)
                : { ...span(section.startTick, section.endTick), "--sec": section.color }}
            >
              <b>{section.name}</b>
            </span>
          );
        })}
        {origin && <span className="strip-origin" style={span(origin.startTick, origin.endTick)} />}
        {regions.map((region) => (
          <span
            key={`s${region.startTick}`}
            className={"strip-sel" + (lifted && regionsOverlap(region, lifted) ? " lifted" : "")}
            style={span(region.startTick, region.endTick)}
          />
        ))}
        {(doc?.redos || []).map((redo) => (
          <span key={`d${redo.id}`} className={"strip-redo" + (redo.active < 0 ? " is-original" : "")} style={span(redo.region.startTick, redo.region.endTick)} />
        ))}
      </div>

      <div
        className="map-track"
        ref={trackRef}
        {...(rangeMode ? { onPointerDown: startTrackPointer } : scrubHandlers)}
        onPointerLeave={() => { if (!scrubRef.current && !dragRef.current) setHover(null); }}
      >
        {view && <span className="track-view" style={span(view.startTick, view.endTick)} />}
        {rangeMode && range && range.startTick > 0.0001 && (
          <span className="video-map-dim" style={{ left: 0, width: pct(range.startTick) }} />
        )}
        {rangeMode && range && range.endTick < total - 0.0001 && (
          <span className="video-map-dim" style={{ left: pct(range.endTick), right: 0 }} />
        )}
        {regions.map((region) => (
          <span key={`t${region.startTick}`} className="track-sel" style={span(region.startTick, region.endTick)} />
        ))}
        <canvas ref={canvasRef} />
        {loops.map((loop, index) => (
          <span key={`l${loop.startTick}`} className={"track-loop" + (index === activeLoop ? " on" : "")} style={span(loop.startTick, loop.endTick)} />
        ))}
        {!rangeMode && hoverTick != null && !scrubbing && (
          <span className={"track-hover" + (hover.section ? " snapped" : "")} style={{ left: `${hoverPct}%`, "--sec": hover.section?.color }} />
        )}
        {!rangeMode && hoverSeconds != null && (
          <span className={"track-time" + (hoverPct > 50 ? " flip" : "")} style={{ left: `${hoverPct}%` }}>
            {hover.section && <b style={{ "--sec": hover.section.color }}>{hover.section.name}</b>}
            {fmtTime(hoverSeconds)}
          </span>
        )}
      </div>

      {pending?.regions.map((region) => (
        <span key={`p${region.startTick}`} className="strip-pending" style={span(region.startTick, region.endTick)} />
      ))}
      {rangeMode && range && (
        <>
          <span className="video-range" style={span(range.startTick, range.endTick)} aria-hidden="true" />
          <span
            className="video-grip is-start"
            style={{ left: pct(range.startTick) }}
            onPointerDown={(e) => startRangeDrag(e, "resize-start")}
            role="presentation"
          />
          <span
            className="video-grip is-end"
            style={{ left: pct(range.endTick) }}
            onPointerDown={(e) => startRangeDrag(e, "resize-end")}
            role="presentation"
          />
        </>
      )}
      {rangeMode ? (
        <span className="video-map-head" style={{ left: pct(headTick) }} aria-hidden="true" />
      ) : (
        <span className="map-playhead" style={{ left: pct(playheadTick) }} {...scrubHandlers}>
          <svg viewBox="0 0 16 54" width="16" height="54" aria-hidden="true">
            <rect className="ph-edge" x="7" y="-2" width="2" height="58" />
            <rect className="ph-edge ph-head" x="2" y="14" width="12" height="18" rx="6" />
            <rect className="ph-fill" x="7" y="-2" width="2" height="58" />
            <rect className="ph-fill ph-head" x="2" y="14" width="12" height="18" rx="6" />
            <path className="ph-grip ph-head" d="M5.5 20.5h5M5.5 23h5M5.5 25.5h5" />
          </svg>
        </span>
      )}
    </div>
  );
}
