// The play-mode readout on the stage: score and stars, the multiplier ring with the streak, star power, notes
// hit and overstrums. Like the games, it leans against the highway's right rail, slanted
// along it, where the eye already is. It is always laid out, so nothing moves when play starts; once the run stops (paused or finished) the same
// spots show the result. Numbers are written straight into the DOM from the frame loop (`update`), never
// through React state.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { t } from "../i18n/index.js";
import { FRET_COLORS } from "../data/notePalette.js";
import { I } from "../icons.jsx";
import { createProjection } from "./projection.js";

// The multiplier's color follows the frets: x1 green, x2 red, x3 yellow, x4 blue (and orange above that).
const MULT_COLORS = [FRET_COLORS[0], FRET_COLORS[0], FRET_COLORS[1], FRET_COLORS[2], FRET_COLORS[3]];
const STAR_COLOR = "#7fdcff";
// Each multiplier step takes ten notes in a row: one notch of the ring per note.
const NOTCHES = 10;
const STARS = 5;
// Space between the board's rail and the readout, and from the stage's edges.
const GAP = 18;
// The rail's outer edge, as a share of the board's half width (the renderer's rail).
const RAIL = 1.08;
// How far up the board (0 strike line, 1 horizon) the readout's middle sits.
const MID = 0.4;
const EDGE = 12;
// The board width (at the strike line, CSS px) the readout is sized for, and how much it may grow beyond it.
const BOARD_AT_SCALE_1 = 420;
const MAX_SCALE = 1.4;

const RING_R = 26;
const RING_C = 2 * Math.PI * RING_R;
const NOTCH_DASH = `${RING_C / NOTCHES - 3.2} ${RING_C}`;

function multColor(mult, star) {
  if (star) return STAR_COLOR;
  return MULT_COLORS[Math.min(MULT_COLORS.length - 1, Math.max(1, mult))] || FRET_COLORS[4];
}

const scoreFormat = new Intl.NumberFormat();

function PlayHud({ phase = "idle", part = "guitar" }, ref) {
  const root = useRef(null);
  const el = useRef({ notches: [], stars: [] });
  const last = useRef(null); // the newest stats, to repaint on a phase change
  const cache = useRef({});
  const phaseRef = useRef(phase);
  const partRef = useRef(part);
  phaseRef.current = phase;
  partRef.current = part;
  const result = phase === "paused" || phase === "done";

  const set = (key, text) => {
    const node = el.current[key];
    if (!node || cache.current[key] === text) return;
    cache.current[key] = text;
    node.textContent = text;
  };
  const toggle = (key, node, name, on) => {
    if (!node || cache.current[key] === on) return;
    cache.current[key] = on;
    node.classList.toggle(name, on);
  };

  const paint = useCallback((stats) => {
    if (!stats) return;
    const done = phaseRef.current === "paused" || phaseRef.current === "done";
    const total = stats.totalNotes || 0;
    const hit = stats.notesHit || 0;
    const combo = stats.combo || 0;
    const max = stats.maxMultiplier || 4;
    const star = stats.starPower;
    const node = root.current;

    set("score", scoreFormat.format(Math.round(stats.score || 0)));
    const stars = Math.max(0, stats.stars || 0);
    for (let i = 0; i < STARS; i++) {
      const fill = Math.round(Math.max(0, Math.min(1, stars - i)) * 100);
      const cell = el.current.stars[i];
      if (cell && cache.current[`star${i}`] !== fill) {
        cache.current[`star${i}`] = fill;
        cell.style.setProperty("--fill", `${fill}%`);
      }
    }
    toggle("gold", el.current.starRow, "is-gold", stars >= STARS + 1);

    // The ring: while playing, the notes toward the next multiplier (full at the top one); once stopped, the
    // share of notes hit.
    let lit;
    if (done) {
      const pct = total ? hit / total : 0;
      lit = Math.round(pct * NOTCHES);
      set("mult", `${Math.round(pct * 100)}%`);
      set("streak", String(stats.maxCombo || 0));
      set("tag", phaseRef.current === "done" ? t("Result") : t("Paused"));
      set("foot", `${hit} / ${total}`);
    } else {
      const base = Math.min(Math.floor(combo / NOTCHES) + 1, max);
      lit = base >= max ? NOTCHES : combo % NOTCHES;
      set("mult", `×${Math.max(1, stats.multiplier || 1)}`);
      set("streak", String(combo));
      set("tag", "");
      // Mid-run the share is of the notes judged so far, not of the whole song.
      const judged = hit + (stats.notesMissed || 0);
      set("foot", judged ? `${Math.round((hit / judged) * 100)}%` : "—");
    }
    if (cache.current.lit !== lit) {
      const prev = cache.current.lit ?? 0;
      cache.current.lit = lit;
      el.current.notches.forEach((n, i) => n?.classList.toggle("on", i < lit));
      // A new multiplier: the ring pops.
      if (!done && lit === NOTCHES && prev < NOTCHES && combo > 0) restart(el.current.ring, "up");
    }
    set("miss", String((partRef.current === "drums" ? stats.overhits : stats.overstrums) || 0));

    if (node) {
      const color = done ? "#f5f8ff" : multColor(stats.multiplier || 1, star?.active);
      if (cache.current.color !== color) { cache.current.color = color; node.style.setProperty("--hud-accent", color); }
      const fill = Math.round((star?.amount || 0) * 100);
      if (cache.current.fill !== fill) { cache.current.fill = fill; el.current.fill.style.width = `${fill}%`; }
      toggle("isStar", node, "is-star", !!star?.active);
      toggle("isReady", node, "is-ready", !!star?.ready && !star?.active);
      toggle("isMax", node, "is-max", !done && lit === NOTCHES);
    }
  }, []);

  // Leans against the board's right rail, about halfway up it, slanted to run along it; the board's size comes
  // from the stage's, like the renderer's.
  useLayoutEffect(() => {
    const node = root.current;
    const stage = node?.parentElement;
    if (!stage || typeof ResizeObserver === "undefined") return undefined;
    const place = () => {
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      if (!w || !h) return;
      const p = createProjection(w, h);
      const run = p.strikeY - p.horizonY;
      // The rail is a straight line on screen: x = centerX + half * scale, with y linear in scale.
      const rail = (y) => p.centerX + p.halfWidthNear * RAIL * p.scaleForY(y);
      const slope = (p.halfWidthNear * RAIL * (1 - p.scaleFar)) / run; // px right per px down
      // It grows with the board on a big stage (full screen), up to a point.
      const scale = Math.max(1, Math.min(MAX_SCALE, (p.halfWidthNear * 2) / BOARD_AT_SCALE_1));
      const width = node.offsetWidth * scale;
      const height = node.offsetHeight * scale;
      const bottom = Math.min(h - EDGE, Math.max(EDGE + height, p.strikeY - run * MID + height / 2));
      const room = w - EDGE - width;
      const left = rail(bottom) + GAP;
      node.style.setProperty("--hud-scale", scale.toFixed(3));
      node.style.setProperty("--hud-skew", `${(Math.atan(slope) * 180 / Math.PI).toFixed(2)}deg`);
      node.classList.toggle("is-over", left > room);
      node.style.left = `${Math.max(EDGE, Math.min(left, room))}px`;
      node.style.bottom = `${Math.round(h - bottom)}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useImperativeHandle(ref, () => ({
    update(stats) { last.current = stats; paint(stats); },
    // A broken streak: the number bounces red.
    broke() { restart(el.current.streakCell, "broke"); },
    // A missed note: the ring shakes and flashes red.
    missed() { restart(el.current.ring, "miss"); },
    reset() { last.current = null; cache.current = {}; },
  }), [paint]);

  useEffect(() => { paint(last.current); }, [phase, part, paint]);

  const miss = part === "drums" ? t("Overhits") : t("Overstrums");
  return (
    <div ref={root} className={"play-hud" + (result ? " is-result" : "")} data-phase={phase} aria-live="off">
      <div className="play-hud-head">
        <b className="play-hud-score" ref={(node) => { el.current.score = node; }}>0</b>
        <span className="play-hud-tag" ref={(node) => { el.current.tag = node; }} />
      </div>
      <div className="play-hud-stars" ref={(node) => { el.current.starRow = node; }} aria-hidden="true">
        {Array.from({ length: STARS }, (_, i) => (
          <span key={i} className="play-hud-star" ref={(node) => { el.current.stars[i] = node; }}>
            <I.star /><I.star className="play-hud-star-fill" />
          </span>
        ))}
      </div>
      <div className="play-hud-combo">
        <div className="play-hud-ring" ref={(node) => { el.current.ring = node; }}>
          <svg viewBox="0 0 64 64" aria-hidden="true">
            {Array.from({ length: NOTCHES }, (_, i) => (
              <circle
                key={i}
                ref={(node) => { el.current.notches[i] = node; }}
                cx="32" cy="32" r={RING_R}
                strokeDasharray={NOTCH_DASH}
                strokeDashoffset={-(RING_C / NOTCHES) * i}
                transform="rotate(-90 32 32)"
              />
            ))}
          </svg>
          <span className="play-hud-mult" ref={(node) => { el.current.mult = node; }}>×1</span>
        </div>
        <div className="play-hud-streak" ref={(node) => { el.current.streakCell = node; }}>
          <b ref={(node) => { el.current.streak = node; }}>0</b>
          <span className="play-hud-label">{result ? t("Best streak") : t("Streak")}</span>
        </div>
      </div>
      <span className="play-hud-meter" aria-hidden="true">
        <i ref={(node) => { el.current.fill = node; }} />
        <I.star className="play-hud-meter-star" />
      </span>
      <div className="play-hud-foot">
        <span className="play-hud-label">{result ? t("Notes hit") : t("Hit")}</span>
        <b className="play-hud-num" ref={(node) => { el.current.foot = node; }}>—</b>
        <span className="play-hud-label">{miss}</span>
        <b className="play-hud-num" ref={(node) => { el.current.miss = node; }}>0</b>
      </div>
    </div>
  );
}

function restart(node, name) {
  if (!node) return;
  node.classList.remove("up", "miss", "broke");
  void node.offsetWidth; // restart the animation
  node.classList.add(name);
}

export default forwardRef(PlayHud);
