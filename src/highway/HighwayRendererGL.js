// Draws the highway with WebGL2. Same interface as HighwayRenderer (the 2D
// canvas one, kept as the fallback): call draw(songTime) each frame.
//
// The board, its rails, beat lines, solo and star power washes are one shader
// pass worked out per pixel in board space (lane position and song time), so
// they stay sharp at any size and cost the same however busy the chart is.
// Gems, fret buttons and flames are painted once with the 2D painters into a
// texture atlas and drawn as textured quads; sustains, stem graphs, bars and
// glows are shaded quads. A frame is a handful of draw calls.

import { LANE_COUNT, LANE_COLORS, createProjection } from "./projection.js";
import { DRUM_COLORS, KICK_COLOR, OPEN_NOTE_COLOR } from "../data/notePalette.js";
import { barSecondsFor, stemBars } from "./stemGraph.js";
import { DRUM_MARK_RGBA, GHOST_ALPHA, ON_LINE, drumMarks, isDrumMarked, pickDrumGem } from "./drumPick.js";
import { HighwayRenderer, EFFECT_PROFILES, STEM_FADE_MS } from "./HighwayRenderer.js";
import { MISS_COLOR, MISS_ALPHA, GEM_HIDDEN, GEM_MISSED, judgedDepth, padState, PLAY_PAST_LINE, TAIL_NONE, TAIL_BURN, TAIL_DIM, chordLook, padLook, tailLook, playVisible, missFade } from "./playLook.js";

// Play mode: the star-power wash while the player's star power is on (and for a moment after).
const PLAY_STAR_ON = [{ start: -1e6, end: 1e9 }];
const OVERSTRUM_LIFE = 0.28;
// A held fret rests this far up, between "down" (0) and a hit's full hop (1).
const PRESS_LIFT = 0.35;

// Star gems turn slowly (one turn in 16 s, fivefold so it repeats every 72°).
// The turn is painted as this many frames and crossfaded between them.
const STAR_FRAMES = 12;
const STAR_PERIOD = (Math.PI * 2) / 5;
// Rails: width as a fraction of the board's half width.
const RAIL = 0.06;
const MAX_BEATS = 32;
const MAX_SOLOS = 4;
// Star power sweeps up the board when it starts and fades when it ends.
const STAR_FADE_OUT = 0.3;
const NO_PHRASES = [];

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function lowerBound(values, target, key) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((key ? values[mid][key] : values[mid]) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// "#rrggbb" -> [r, g, b] in 0..1.
function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
// Toward white (amt > 0) or black (amt < 0).
function shadeRgb(c, amt) {
  const target = amt < 0 ? 0 : 1;
  const t = Math.abs(amt);
  return [c[0] + (target - c[0]) * t, c[1] + (target - c[1]) * t, c[2] + (target - c[2]) * t];
}
function rgba(c, a) {
  return [c[0], c[1], c[2], a];
}
// "#rrggbb" toward white (amt > 0) or black (amt < 0), as a CSS color.
function shadeCss(hex, amt, a = 1) {
  const c = shadeRgb(rgb(hex), amt);
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
}
// How high a fret's top stands, 0..1, `e` seconds after a hit: it snaps up
// at once and eases back down into its socket.
const FRET_SETTLE = 0.13;
// Where the deck's front edge sits below the strike line, in gem radii.
const DECK_FRONT = 0.86;
function fretHop(e) {
  if (!(e >= 0) || e >= FRET_SETTLE) return 0;
  return 0.5 + 0.5 * Math.cos((e / FRET_SETTLE) * Math.PI);
}

// The socket a fret sits in: its shadow on the deck, a dark collar and the
// well that shows under the top when it hops up.
function paintFretBase(ctx, x, y, r) {
  const ellipse = (cy, rx, ry) => {
    ctx.beginPath();
    ctx.ellipse(x, cy, rx, ry, 0, 0, Math.PI * 2);
  };
  ctx.save();
  ctx.translate(x, y + r * 0.3);
  ctx.scale(r * 1.22, r * 0.46);
  const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  shadow.addColorStop(0, "rgba(0,0,0,0.55)");
  shadow.addColorStop(0.75, "rgba(0,0,0,0.3)");
  shadow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = shadow;
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  // The collar's front wall, then its top.
  ellipse(y + r * 0.28, r * 1.14, r * 0.44);
  ctx.fillStyle = "#07090d";
  ctx.fill();
  const collar = ctx.createLinearGradient(0, y - r * 0.25, 0, y + r * 0.65);
  collar.addColorStop(0, "#3a4554");
  collar.addColorStop(0.5, "#1a212b");
  collar.addColorStop(1, "#262e3a");
  ellipse(y + r * 0.2, r * 1.14, r * 0.44);
  ctx.fillStyle = collar;
  ctx.fill();
  const well = ctx.createLinearGradient(0, y - r * 0.3, 0, y + r * 0.5);
  well.addColorStop(0, "#010203");
  well.addColorStop(1, "#0b1016");
  ellipse(y + r * 0.12, r * 1.02, r * 0.37);
  ctx.fillStyle = well;
  ctx.fill();
}

// A fret's top: a short colored puck with a metal shoulder around its
// center. It's the part that hops on a hit; lit, its center glows.
function paintFretTop(ctx, x, y, r, color, lit, glow) {
  const ellipse = (cy, rx, ry) => {
    ctx.beginPath();
    ctx.ellipse(x, cy, rx, ry, 0, 0, Math.PI * 2);
  };
  const t = r * 0.2;
  ctx.save();
  if (lit) {
    ctx.shadowColor = color;
    ctx.shadowBlur = r * (0.6 + glow * 0.8);
  }
  // The puck's side, lit like a short cylinder.
  const side = ctx.createLinearGradient(x - r * 1.02, 0, x + r * 1.02, 0);
  side.addColorStop(0, shadeCss(color, lit ? -0.45 : -0.7));
  side.addColorStop(0.35, shadeCss(color, lit ? 0.05 : -0.3));
  side.addColorStop(1, shadeCss(color, lit ? -0.5 : -0.75));
  ctx.beginPath();
  ctx.ellipse(x, y + t, r * 1.02, r * 0.385, 0, 0, Math.PI);
  ctx.lineTo(x - r * 1.02, y);
  ctx.lineTo(x + r * 1.02, y);
  ctx.closePath();
  ctx.fillStyle = side;
  ctx.fill();
  ctx.shadowBlur = 0;
  const ring = ctx.createLinearGradient(0, y - r * 0.4, 0, y + r * 0.4);
  ring.addColorStop(0, shadeCss(color, lit ? 0.6 : 0.3));
  ring.addColorStop(0.45, lit ? shadeCss(color, 0.2) : color);
  ring.addColorStop(1, shadeCss(color, lit ? -0.05 : -0.3));
  ellipse(y, r * 1.02, r * 0.385);
  ctx.fillStyle = ring;
  ctx.fill();
  ctx.restore();

  const metal = ctx.createLinearGradient(0, y - r * 0.34, 0, y + r * 0.3);
  metal.addColorStop(0, "#d8e2ea");
  metal.addColorStop(0.35, "#6c7c8c");
  metal.addColorStop(0.7, "#cfdbe4");
  metal.addColorStop(1, "#4a5562");
  ellipse(y - r * 0.02, r * 0.85, r * 0.315);
  ctx.fillStyle = metal;
  ctx.fill();
  // The center: a dark dish with a button in it, or a light in the lane's
  // color when lit.
  const dish = ctx.createLinearGradient(0, y - r * 0.3, 0, y + r * 0.22);
  dish.addColorStop(0, lit ? shadeCss(color, -0.2) : "#020306");
  dish.addColorStop(1, lit ? shadeCss(color, 0.35) : "#0e141c");
  ellipse(y - r * 0.035, r * 0.68, r * 0.255);
  ctx.fillStyle = dish;
  ctx.fill();
  const cy = y - r * 0.06;
  ellipse(cy, r * 0.5, r * 0.17);
  const button = ctx.createLinearGradient(0, cy - r * 0.17, 0, cy + r * 0.17);
  button.addColorStop(0, lit ? "#ffffff" : "#4a5562");
  button.addColorStop(0.55, lit ? shadeCss(color, 0.55) : "#1d2530");
  button.addColorStop(1, lit ? shadeCss(color, 0.1) : "#0d1219");
  ctx.fillStyle = button;
  ctx.fill();
  ctx.lineWidth = Math.max(1, r * 0.03);
  ctx.strokeStyle = lit ? shadeCss(color, 0.8) : "#6f7e8a";
  ctx.stroke();
  ellipse(cy - r * 0.06, r * 0.3, r * 0.055);
  ctx.fillStyle = lit ? "rgba(255,255,255,0.55)" : "rgba(220,235,250,0.16)";
  ctx.fill();
}

// A cymbal hit rocks its pad like a struck cymbal: the tilt in degrees,
// `e` seconds after the hit.
const CYMBAL_ROCK = [[0, 0], [0.067, -17], [0.117, 10], [0.167, -14], [0.233, 0]];
function cymbalRock(e) {
  if (!(e >= 0) || e >= 0.233) return 0;
  for (let i = 1; i < CYMBAL_ROCK.length; i++) {
    const [t1, v1] = CYMBAL_ROCK[i];
    if (e <= t1) {
      const [t0, v0] = CYMBAL_ROCK[i - 1];
      const k = (e - t0) / (t1 - t0);
      return v0 + (v1 - v0) * k * k * (3 - 2 * k);
    }
  }
  return 0;
}
// A kick punches the drum bar down: 1 at the bottom, `e` seconds after it.
// It drops fast, springs back a little past rest, then settles.
const KICK_PUNCH = 0.028;
const KICK_SETTLE = 0.2;
function kickThump(e) {
  if (!(e >= 0) || e >= KICK_SETTLE) return 0;
  if (e < KICK_PUNCH) return Math.sin((e / KICK_PUNCH) * Math.PI * 0.5);
  const k = (e - KICK_PUNCH) / (KICK_SETTLE - KICK_PUNCH);
  return Math.cos(k * Math.PI * 1.5) * (1 - k) * (1 - k);
}
// How bright a kick's flash is, `e` seconds after it: 1 down to 0.
function kickFlash(e, life) {
  if (!(e >= 0) || e >= life) return 0;
  const k = e / life;
  return (1 - k) * (1 - k);
}

// A trapezoid with rounded corners, narrower at the back as the board is.
function trapezoid(ctx, x, yT, yB, hwT, hwB, rad) {
  ctx.beginPath();
  ctx.moveTo(x, yT);
  ctx.arcTo(x + hwT, yT, x + hwB, yB, rad);
  ctx.arcTo(x + hwB, yB, x - hwB, yB, rad);
  ctx.arcTo(x - hwB, yB, x - hwT, yT, rad);
  ctx.arcTo(x - hwT, yT, x, yT, rad);
  ctx.closePath();
}

// The slot a drum pad sits in: dark, seen only when the pad hops.
function paintDrumPadBase(ctx, x, y, r) {
  trapezoid(ctx, x, y - r * 0.54, y + r * 0.48, r * 1.3, r * 1.37, r * 0.1);
  ctx.fillStyle = "#020304";
  ctx.fill();
}

// A drum pad, as rhythm games draw them: a colored frame set flush in the
// bar, split into a short window over a tall one, both of tinted glass. Lit,
// the glass fills with the pad's light.
function paintDrumPadTop(ctx, x, y, r, color, lit, glow) {
  const yT = y - r * 0.54;
  const yB = y + r * 0.4;
  const hwT = r * 1.28;
  const hwB = r * 1.35;
  const t = r * 0.07;
  const rad = r * 0.1;
  const rail = r * 0.095;
  ctx.save();
  if (lit) {
    ctx.shadowColor = color;
    ctx.shadowBlur = r * (0.5 + glow * 0.7);
  }
  // A thin front edge, then the frame.
  trapezoid(ctx, x, yT + t, yB + t, hwT, hwB, rad);
  ctx.fillStyle = shadeCss(color, lit ? -0.2 : -0.55);
  ctx.fill();
  ctx.shadowBlur = 0;
  const frame = ctx.createLinearGradient(0, yT, 0, yB);
  frame.addColorStop(0, shadeCss(color, lit ? 0.6 : 0.12));
  frame.addColorStop(0.4, lit ? shadeCss(color, 0.3) : color);
  frame.addColorStop(1, shadeCss(color, lit ? 0.05 : -0.2));
  trapezoid(ctx, x, yT, yB, hwT, hwB, rad);
  ctx.fillStyle = frame;
  ctx.fill();
  ctx.restore();
  // The windows: the bar between them sits a third of the way down.
  const wT = yT + rail;
  const wB = yB - rail;
  const split = wT + (wB - wT) * 0.36;
  const bar = r * 0.045;
  const at = (yy) => hwT + ((hwB - hwT) * (yy - yT)) / (yB - yT) - rail;
  for (const [y0, y1] of [[wT, split - bar], [split + bar, wB]]) {
    trapezoid(ctx, x, y0, y1, at(y0), at(y1), r * 0.04);
    const glass = ctx.createLinearGradient(0, y0, 0, y1);
    if (lit) {
      glass.addColorStop(0, shadeCss(color, 0.85));
      glass.addColorStop(0.6, shadeCss(color, 0.4));
      glass.addColorStop(1, shadeCss(color, 0.15));
    } else {
      glass.addColorStop(0, shadeCss(color, -0.95));
      glass.addColorStop(1, shadeCss(color, -0.86));
    }
    ctx.fillStyle = glass;
    ctx.fill();
    // The frame's inner lip shades the top of the glass; the bottom edge
    // catches a little of the pad's color.
    ctx.save();
    ctx.clip();
    ctx.fillStyle = lit ? "rgba(255,255,255,0.3)" : "rgba(0,0,0,0.55)";
    ctx.fillRect(x - hwB, y0, hwB * 2, Math.max(1, (y1 - y0) * 0.25));
    ctx.fillStyle = lit ? "rgba(255,255,255,0.25)" : shadeCss(color, -0.55, 0.45);
    ctx.fillRect(x - hwB, y1 - Math.max(1, r * 0.035), hwB * 2, Math.max(1, r * 0.035));
    ctx.restore();
  }
  // A thin highlight along the frame's back edge.
  ctx.beginPath();
  ctx.moveTo(x - hwT + rad, yT + 0.5);
  ctx.lineTo(x + hwT - rad, yT + 0.5);
  ctx.lineWidth = Math.max(1, r * 0.025);
  ctx.strokeStyle = lit ? "rgba(255,255,255,0.7)" : "rgba(255,255,255,0.4)";
  ctx.stroke();
}

// The metal between two drum pads: a pair of rounded ribs, lit across like
// bent chrome and falling into shadow toward the bar.
function paintPadRibs(ctx, x, y, r) {
  const w = r * 0.2;
  const gap = r * 0.014;
  const top = y - r * 0.55;
  const bottom = y + r * 0.62;
  const bow = r * 0.025;
  for (const side of [-1, 1]) {
    const x0 = side < 0 ? x - gap / 2 - w : x + gap / 2;
    const x1 = x0 + w;
    const mid = (top + bottom) / 2;
    // Bent strip: both edges bow a little away from the gap.
    ctx.beginPath();
    ctx.moveTo(x0 + w * 0.3, top);
    ctx.lineTo(x1 - w * 0.3, top);
    ctx.quadraticCurveTo(x1, top, x1, top + w * 0.35);
    ctx.quadraticCurveTo(x1 + side * bow, mid, x1, bottom);
    ctx.lineTo(x0, bottom);
    ctx.quadraticCurveTo(x0 + side * bow, mid, x0, top + w * 0.35);
    ctx.quadraticCurveTo(x0, top, x0 + w * 0.3, top);
    ctx.closePath();
    const across = ctx.createLinearGradient(x0, 0, x1, 0);
    const lit = side < 0 ? [0.42, 0.58] : [0.32, 0.5];
    across.addColorStop(0, "#2c323a");
    across.addColorStop(0.12, "#7d8794");
    across.addColorStop(lit[0], "#d8dfe7");
    across.addColorStop(lit[1], "#c3cbd5");
    across.addColorStop(0.88, "#69737f");
    across.addColorStop(1, "#262b32");
    ctx.fillStyle = across;
    ctx.fill();
    const down = ctx.createLinearGradient(0, top, 0, bottom);
    down.addColorStop(0, "rgba(255,255,255,0.15)");
    down.addColorStop(0.25, "rgba(255,255,255,0)");
    down.addColorStop(0.75, "rgba(0,0,0,0.1)");
    down.addColorStop(1, "rgba(0,0,0,0.45)");
    ctx.fillStyle = down;
    ctx.fill();
  }
}

// ---------------------------------------------------------------- shaders

const BOARD_VS = `#version 300 es
in vec2 aCorner;
uniform vec2 uSize;
uniform vec4 uRect;
void main() {
  vec2 pos = mix(uRect.xy, uRect.zw, aCorner);
  gl_Position = vec4(pos.x / uSize.x * 2.0 - 1.0, 1.0 - pos.y / uSize.y * 2.0, 0.0, 1.0);
}`;

const BOARD_FS = `#version 300 es
precision highp float;
uniform vec2 uDev;
uniform float uShift;
uniform float uDpr;
uniform vec4 uProj;   // centerX, horizonY, strikeY, scaleFar
uniform vec4 uProj2;  // halfWidthNear, lanes, zMax, lookAhead
uniform float uSong;
uniform float uHeight;
uniform int uMode;    // 0 board, 1 horizon haze
uniform vec3 uLane[5];
uniform vec4 uBeat[${MAX_BEATS}]; // time, strength (1 beat, 2 bar)
uniform int uBeatN;
uniform vec4 uSolo[${MAX_SOLOS}]; // start, end, pulse (-1 when not playing)
uniform int uSoloN;
uniform vec4 uStar;   // start, end, pulse, on
uniform float uStrikeR;
out vec4 outColor;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uDev.y - gl_FragCoord.y) / uDpr - vec2(0.0, uShift);
  float cx = uProj.x, hy = uProj.y, sy = uProj.z, sf = uProj.w;
  float half0 = uProj2.x, lanes = uProj2.y, zMax = uProj2.z, look = uProj2.w;
  float scale = sf + (p.y - hy) * (1.0 - sf) / (sy - hy);
  if (scale <= sf) discard;
  float d = (1.0 / scale - 1.0) / zMax;
  float u = (p.x - cx) / (half0 * scale);
  float au = abs(u);
  float t = uSong + d * look;
  float fu = fwidth(u);
  float ft = max(fwidth(t), 1e-6);
  float nearAmt = 1.0 - clamp(d, 0.0, 1.0);

  if (uMode == 1) {
    // Haze over the far end, on top of the notes, so they settle into the distance.
    if (au > 1.0 + ${RAIL.toFixed(3)}) discard;
    float k = clamp((p.y - hy) / ((sy - hy) * 0.3), 0.0, 1.0);
    float a = k < 0.5 ? mix(0.31, 0.13, k / 0.5) : mix(0.13, 0.0, (k - 0.5) / 0.5);
    outColor = vec4(vec3(7.0, 9.0, 15.0) / 255.0 * a, a);
    return;
  }
  if (au > 1.0 + ${RAIL.toFixed(3)} + fu * 1.5) discard;

  // Solo: a violet stretch of board between two gates, the rails lit with it.
  float soloIn = 0.0;
  float soloPulse = 0.0;
  float gate = 0.0;
  float gateHalf = max(2.0, 4.0 * scale) * uDpr * 0.5;
  for (int i = 0; i < ${MAX_SOLOS}; i++) {
    if (i >= uSoloN) break;
    vec4 s = uSolo[i];
    if (t >= s.x && t <= s.y) {
      soloIn = 1.0;
      soloPulse = max(soloPulse, s.z);
    }
    gate = max(gate, clamp(gateHalf + 0.5 - abs(t - s.x) / ft, 0.0, 1.0));
    gate = max(gate, clamp(gateHalf + 0.5 - abs(t - s.y) / ft, 0.0, 1.0));
  }

  // Star power: rises up the board from the strike line, fades when it ends.
  float star = 0.0;
  if (uStar.w > 0.5) {
    float reach = (uSong - uStar.x) / 0.35;
    float cover = clamp((reach - d) / 0.12, 0.0, 1.0);
    float leave = 1.0 - clamp((uSong - uStar.y) / ${STAR_FADE_OUT.toFixed(2)}, 0.0, 1.0);
    star = cover * leave;
  }

  float f = clamp((p.y - hy) / (uHeight - hy), 0.0, 1.0);
  vec3 col;
  float alpha = 1.0;

  if (au <= 1.0) {
    vec3 c0 = vec3(10.0, 15.0, 27.0) / 255.0;
    vec3 c1 = vec3(21.0, 31.0, 47.0) / 255.0;
    vec3 c2 = vec3(9.0, 14.0, 24.0) / 255.0;
    col = f < 0.6 ? mix(c0, c1, f / 0.6) : mix(c1, c2, (f - 0.6) / 0.4);

    float L = (u + 1.0) * 0.5 * lanes;
    int li = int(clamp(floor(L), 0.0, lanes - 1.0));
    float tint = f < 0.8 ? mix(0.0, 0.05, f / 0.8) : mix(0.05, 0.025, (f - 0.8) / 0.2);
    col = mix(col, uLane[li], tint);

    // A faint grain that travels with the chart, so the board itself moves.
    float grainFade = (1.0 - smoothstep(0.5, 0.95, d)) * clamp(1.0 - ft * 9.0 * 2.0, 0.0, 1.0);
    float g = vnoise(vec2(L * 3.0, t * 2.2)) * 0.65 + vnoise(vec2(L * 7.0, t * 6.0)) * 0.35;
    col *= 1.0 + (g - 0.5) * 0.22 * grainFade;

    // Lane wells: each lane a touch lighter down its middle.
    float inLane = abs(fract(L) - 0.5) * 2.0;
    col *= 1.0 + 0.06 * (1.0 - inLane * inLane) * nearAmt;
    // Darker toward the rails, so the board reads as a raised track.
    col *= 1.0 - 0.3 * smoothstep(0.78, 1.0, au);

    if (soloIn > 0.0) {
      float a = (0.12 + 0.1 * nearAmt) * (soloPulse > 0.0 ? 1.15 + 0.15 * soloPulse : 1.0);
      col = mix(col, vec3(168.0, 110.0, 255.0) / 255.0, a);
    }
    if (star > 0.0) {
      float pulse = uStar.z;
      float wash = f < 0.55 ? mix(0.0, pulse * 0.45, f / 0.55) : mix(pulse * 0.45, pulse, (f - 0.55) / 0.45);
      col = mix(col, vec3(105.0, 210.0, 255.0) / 255.0, wash * star);
    }

    // Beat lines: bars stronger than beats; a lit leading edge over a soft shadow.
    float strikeFade = clamp((sy - uStrikeR * 0.6 - p.y) / (uStrikeR * 0.75), 0.0, 1.0);
    for (int i = 0; i < ${MAX_BEATS}; i++) {
      if (i >= uBeatN) break;
      vec4 b = uBeat[i];
      float bar = step(1.5, b.y);
      float h = max(1.0, (bar > 0.5 ? 3.0 : 1.8) * scale) * uDpr;
      float dpx = (t - b.x) / ft; // + is farther up the board
      if (abs(dpx) > h + 2.0) continue;
      float cov = clamp(h * 0.5 + 0.5 - abs(dpx), 0.0, 1.0);
      float lit = mix(0.16, 0.4, bar) * (0.35 + 0.65 * scale);
      vec3 lineCol = mix(vec3(0.62, 0.72, 0.86), vec3(0.86, 0.92, 1.0), clamp(dpx / (h * 0.5) * 0.5 + 0.5, 0.0, 1.0));
      col = mix(col, lineCol, cov * lit * strikeFade);
      // Shadow just nearer than the line gives it a little height.
      float sh = clamp(1.0 - abs(dpx + h * 0.9) / (h * 0.8 + 0.5), 0.0, 1.0);
      col *= 1.0 - sh * 0.22 * strikeFade * mix(0.6, 1.0, bar);
    }

    // Lane dividers.
    float k = floor(L + 0.5);
    if (k >= 1.0 && k <= lanes - 1.0) {
      float px = abs(L - k) / max(fwidth(L), 1e-5);
      float w = 0.5 * uDpr;
      col = mix(col, vec3(186.0, 205.0, 231.0) / 255.0, (0.07 + 0.07 * nearAmt) * clamp(w + 0.5 - px, 0.0, 1.0));
    }
    if (gate > 0.0) col = mix(col, vec3(201.0, 163.0, 255.0) / 255.0, gate);

    // Star power: a bright band hugging the strike line.
    if (star > 0.0) {
      float bandH = max(8.0, uStrikeR * 1.6);
      float bd = abs(p.y - sy) / bandH;
      col += vec3(150.0, 230.0, 255.0) / 255.0 * max(0.0, 1.0 - bd) * uStar.z * 0.85 * star;
    }
    // A thin dark seam where the board meets the rail.
    float seam = clamp(1.0 - (1.0 - au) / (fu * 2.5 * uDpr), 0.0, 1.0);
    col *= 1.0 - 0.6 * seam;
  } else {
    // Rails: a rounded metal lip along each edge, lit from above. On a small
    // canvas the rail is only a few pixels wide and its thin highlight
    // would land between pixel centers row by row, so the profile is
    // averaged across each pixel.
    float s0 = (au - 1.0) / ${RAIL.toFixed(3)};
    float ds = fu / ${RAIL.toFixed(3)};
    float body = 0.0;
    float lip = 0.0;
    vec3 steel = vec3(0.0);
    for (int k = 0; k < 5; k++) {
      float s = clamp(s0 + (float(k) / 4.0 - 0.5) * ds, 0.0, 1.0);
      float b = 0.32 + 0.45 * pow(sin(3.14159 * s), 0.8);
      float l = exp(-pow((s - 0.2) / 0.1, 2.0));
      body += b * 0.2;
      lip += l * 0.2;
      steel += (vec3(0.38, 0.47, 0.6) * b + vec3(0.8, 0.9, 1.0) * l * 0.7) * (1.0 - 0.6 * smoothstep(0.7, 1.0, s)) * 0.2;
    }
    vec3 glowCol = vec3(0.0);
    float glowAmt = 0.0;
    if (soloIn > 0.0) {
      glowCol = vec3(185.0, 135.0, 255.0) / 255.0;
      glowAmt = soloPulse > 0.0 ? 0.6 + 0.3 * soloPulse : 0.55;
    }
    if (star > 0.0) {
      glowCol = mix(glowCol, vec3(120.0, 220.0, 255.0) / 255.0, star);
      glowAmt = max(glowAmt, star * (0.55 + uStar.z * 1.2));
    }
    steel = mix(steel, glowCol * (0.8 + 0.6 * body) + vec3(1.0) * lip * 0.35, glowAmt);
    // Dim toward the horizon, brightest just past the strike line.
    float ramp = d > 0.0 ? mix(1.0, 0.35, smoothstep(0.2, 1.0, d)) : mix(1.0, 0.7, clamp(-d * 3.0, 0.0, 1.0));
    col = steel * ramp;
    alpha = clamp((1.0 + ${RAIL.toFixed(3)} - au) / fu + 0.5, 0.0, 1.0);
  }

  // The far end dissolves instead of stopping at a hard edge.
  alpha *= 1.0 - smoothstep(0.88, 1.0, d);
  outColor = vec4(col * alpha, alpha);
}`;

const SHAPE_VS = `#version 300 es
in vec2 aCorner;
in vec4 aRect;    // x, y, w, h (css px)
in vec4 aParams;  // corner radius, mask (0 rounded rect, 1 ellipse), gradient (0 down, 1 across, 2 out), side fade
in vec4 aC0;
in vec4 aC1;
in vec4 aC2;
in vec4 aExtra;   // middle stop, end fade, ring width (0 = filled)
uniform vec2 uSize;
uniform float uDpr;
out vec2 vLocal;
flat out vec2 vHalf;
flat out vec4 vParams;
flat out vec4 vC0;
flat out vec4 vC1;
flat out vec4 vC2;
flat out vec4 vExtra;
void main() {
  vec2 halfSize = aRect.zw * 0.5;
  vec2 center = aRect.xy + halfSize;
  vec2 ext = halfSize + 1.5 / uDpr;
  vec2 local = (aCorner * 2.0 - 1.0) * ext;
  vec2 pos = center + local;
  gl_Position = vec4(pos.x / uSize.x * 2.0 - 1.0, 1.0 - pos.y / uSize.y * 2.0, 0.0, 1.0);
  vLocal = local;
  vHalf = max(halfSize, vec2(1e-3));
  vParams = aParams;
  vC0 = vec4(aC0.rgb * aC0.a, aC0.a);
  vC1 = vec4(aC1.rgb * aC1.a, aC1.a);
  vC2 = vec4(aC2.rgb * aC2.a, aC2.a);
  vExtra = aExtra;
}`;

const SHAPE_FS = `#version 300 es
precision highp float;
uniform float uDpr;
in vec2 vLocal;
flat in vec2 vHalf;
flat in vec4 vParams;
flat in vec4 vC0;
flat in vec4 vC1;
flat in vec4 vC2;
flat in vec4 vExtra;
out vec4 outColor;
void main() {
  float dist;
  if (vParams.y < 0.5) {
    float r = min(vParams.x, min(vHalf.x, vHalf.y));
    vec2 q = abs(vLocal) - vHalf + r;
    dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  } else {
    dist = (length(vLocal / vHalf) - 1.0) * min(vHalf.x, vHalf.y);
  }
  // A ring draws only a band of its width just inside the edge.
  if (vExtra.z > 0.0) dist = abs(dist + vExtra.z * 0.5) - vExtra.z * 0.5;
  float cov = clamp(0.5 - dist * uDpr, 0.0, 1.0);
  if (cov <= 0.0) discard;
  vec2 g01 = clamp(vLocal / vHalf * 0.5 + 0.5, 0.0, 1.0);
  float g = vParams.z < 0.5 ? g01.y : vParams.z < 1.5 ? g01.x : clamp(length(vLocal / vHalf), 0.0, 1.0);
  float mid = vExtra.x;
  vec4 c = g < mid ? mix(vC0, vC1, g / mid) : mix(vC1, vC2, (g - mid) / (1.0 - mid));
  if (vParams.w > 0.0) c *= smoothstep(0.0, vParams.w, g01.x) * smoothstep(0.0, vParams.w, 1.0 - g01.x);
  if (vExtra.y > 0.0) c *= smoothstep(0.0, vExtra.y, g01.y) * smoothstep(0.0, vExtra.y, 1.0 - g01.y);
  outColor = c * cov;
}`;

const SPRITE_VS = `#version 300 es
in vec2 aCorner;
in vec4 aDst;
in vec4 aUvA;
in vec4 aUvB;
in vec4 aAM;
uniform vec2 uSize;
out vec2 vA;
out vec2 vB;
flat out vec2 vAM;
void main() {
  // aAM.z turns the sprite about its middle (radians, clockwise on screen).
  vec2 local = (aCorner - 0.5) * aDst.zw;
  float c = cos(aAM.z), s = sin(aAM.z);
  vec2 pos = aDst.xy + 0.5 * aDst.zw + vec2(c * local.x - s * local.y, s * local.x + c * local.y);
  gl_Position = vec4(pos.x / uSize.x * 2.0 - 1.0, 1.0 - pos.y / uSize.y * 2.0, 0.0, 1.0);
  vA = mix(aUvA.xy, aUvA.zw, aCorner);
  vB = mix(aUvB.xy, aUvB.zw, aCorner);
  vAM = aAM.xy;
}`;

const SPRITE_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
in vec2 vA;
in vec2 vB;
flat in vec2 vAM;
out vec4 outColor;
void main() {
  vec4 c = texture(uTex, vA);
  if (vAM.y > 0.0) c = mix(c, texture(uTex, vB), vAM.y);
  outColor = c * vAM.x;
}`;

const STRIP_VS = `#version 300 es
in vec2 aPos;
in vec4 aColor;
in vec2 aCoord;   // across (-1..1), perspective scale
in vec4 aParams;  // mode, held, phase, tail depth
uniform vec2 uSize;
out vec4 vColor;
out vec2 vCoord;
flat out vec4 vParams;
void main() {
  gl_Position = vec4(aPos.x / uSize.x * 2.0 - 1.0, 1.0 - aPos.y / uSize.y * 2.0, 0.0, 1.0);
  vColor = aColor;
  vCoord = aCoord;
  vParams = aParams;
}`;

// Sustains. The tail is a lit tube: a soft glow around a colored body that is
// brightest down its middle with a white core. Held, it glows harder, ripples
// gently and carries two light strands down to the fret.
const STRIP_FS = `#version 300 es
precision highp float;
uniform float uZMax;
uniform float uSong;
uniform float uMotion;
in vec4 vColor;
in vec2 vCoord;
flat in vec4 vParams;
out vec4 outColor;
const float GLOW = 1.8; // glow half width over body half width
void main() {
  int mode = int(vParams.x + 0.5);
  if (mode == 0) {
    outColor = vec4(vColor.rgb * vColor.a, vColor.a);
    return;
  }
  float depth = (1.0 / max(vCoord.y, 1e-4) - 1.0) / uZMax;
  float held = vParams.y;
  float phase = vParams.z;
  float tailDepth = max(vParams.w, 1e-3);
  float along = clamp(depth / tailDepth, 0.0, 1.0);
  float env = sin(3.14159 * along);
  vec3 c = vColor.rgb;
  float fade = vColor.a;

  if (mode == 2) {
    // Open sustain: a wide, faint band edged in the open color.
    float a = abs(vCoord.x);
    float fa = max(fwidth(vCoord.x), 1e-5);
    float fill = mix(0.08, held > 0.5 ? 0.46 : 0.26, 1.0 - along);
    float edge = clamp(1.0 - abs(a - 0.985) / (fa * 1.5), 0.0, 1.0) * (held > 0.5 ? 0.85 : 0.5);
    vec4 o = vec4(c * fill, fill);
    o = mix(o, vec4(c, 1.0), edge);
    if (held > 0.5 && uMotion > 0.5) {
      for (int i = 0; i < 2; i++) {
        float side = i == 0 ? -1.0 : 1.0;
        float s = side * 0.93 + sin(depth * 19.0 + phase + float(i) * 3.14159) * 0.018 * env;
        float lw = clamp(1.0 - abs(vCoord.x - s) / (fa * 1.2), 0.0, 1.0);
        o = mix(o, vec4(1.0), lw * 0.5);
      }
    }
    float tail = smoothstep(tailDepth, tailDepth - 0.02, depth);
    outColor = o * fade * tail;
    return;
  }

  float k0 = vCoord.x * GLOW;
  float fk = max(fwidth(k0), 1e-5);
  float wob = held * uMotion * sin(depth * 15.0 - uSong * 11.0) * 0.09 * env;
  // A round end: within a body width of the tail, the tube narrows along a circle.
  float fromTail = (tailDepth - depth) / max(fwidth(depth), 1e-6);
  float capY = clamp(fromTail * fk, 0.0, 1.0);
  float cap = sqrt(max(1.0 - (1.0 - capY) * (1.0 - capY), 1e-4));
  float k = (k0 - wob) / cap;
  float ak = abs(k);

  float glow = ak > 1.0 ? pow(clamp(1.0 - (ak - 1.0) / (GLOW - 1.0), 0.0, 1.0), 2.0) : 0.0;
  float glowA = glow * mix(0.18, 0.5, held);
  float bodyCov = clamp((1.0 - ak) / fk + 0.5, 0.0, 1.0);
  vec3 body = c * mix(1.3, 0.62, ak * ak);
  body = mix(body, c * 0.28, smoothstep(0.8, 1.0, ak) * 0.75);
  float core = exp(-pow(k / 0.26, 2.0)) * mix(0.3, 0.55, held);
  body = mix(body, vec3(1.0), core);
  if (held > 0.5 && uMotion > 0.5) {
    for (int i = 0; i < 2; i++) {
      float s = sin(depth * 19.0 + phase + float(i) * 3.14159) * 0.48 * env;
      float px = abs(k - s) / fk;
      float w = i == 1 ? 0.9 : 2.4;
      float a = i == 1 ? 0.55 : 0.16;
      body = mix(body, vec3(1.0), a * clamp(w + 0.5 - px, 0.0, 1.0));
    }
  }
  float bodyA = mix(0.7, 0.97, held);
  vec4 o = vec4(c * glowA, glowA) * (1.0 - bodyCov) + vec4(body * bodyA, bodyA) * bodyCov;
  outColor = o * fade;
}`;

// Hit fire: a column of flame drawn from scrolling noise, white-hot at its
// root, warm through the middle and edged in the lane's color. As it ages
// the noise eats it from the outside in, so it breaks into licks and is gone.
const FLAME_VS = `#version 300 es
in vec2 aCorner;
in vec4 aRect;    // x, y (top left), w, h
in vec4 aColor;   // lane rgb, strength
in vec4 aParams;  // age 0..1, seed, held, lean
uniform vec2 uSize;
out vec2 vUv;
flat out vec4 vColor;
flat out vec4 vParams;
void main() {
  vec2 pos = aRect.xy + aCorner * aRect.zw;
  gl_Position = vec4(pos.x / uSize.x * 2.0 - 1.0, 1.0 - pos.y / uSize.y * 2.0, 0.0, 1.0);
  vUv = vec2(aCorner.x * 2.0 - 1.0, 1.0 - aCorner.y);
  vColor = aColor;
  vParams = aParams;
}`;

const FLAME_FS = `#version 300 es
precision highp float;
uniform float uTime;
in vec2 vUv;
flat in vec4 vColor;
flat in vec4 vParams;
out vec4 outColor;
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = p * 2.03 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return v;
}
void main() {
  float age = vParams.x;
  float seed = vParams.y;
  float held = vParams.z;
  float lean = vParams.w;
  float y = vUv.y;
  float speed = mix(3.4, 2.4, held);
  vec2 q = vec2(vUv.x * 1.4 + seed, y * 1.5 - uTime * speed);
  float n = fbm(q * 2.2);
  float n2 = fbm(q * 4.6 + vec2(3.1, seed));
  float x = vUv.x - lean * y * y - (n - 0.5) * 0.85 * y;
  float width = mix(0.95, 0.2, pow(y, 0.85));
  float across = 1.0 - abs(x) / max(width, 1e-3);
  float heat = across * (1.0 - y * 0.85) + (n2 - 0.5) * 0.75 * (0.35 + y) - age * 1.0 + 0.12;
  heat *= smoothstep(-0.02, 0.07, y) * (1.0 - smoothstep(0.82, 1.0, y));
  float a = smoothstep(0.04, 0.3, heat);
  if (a <= 0.0) discard;
  vec3 lane = vColor.rgb;
  vec3 warm = mix(lane, vec3(1.0, 0.8, 0.42), 0.6);
  vec3 col = mix(lane * 0.85, warm, smoothstep(0.22, 0.5, heat));
  col = mix(col, vec3(1.0, 0.97, 0.88), smoothstep(0.52, 0.85, heat));
  float alpha = a * vColor.a;
  outColor = vec4(col * alpha, alpha);
}`;

// ---------------------------------------------------------------- GL helpers

function compileProgram(gl, vsSource, fsSource) {
  const shader = (type, source) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      gl.deleteShader(s);
      throw new Error(`Highway shader failed: ${log}`);
    }
    return s;
  };
  const program = gl.createProgram();
  const vs = shader(gl.VERTEX_SHADER, vsSource);
  const fs = shader(gl.FRAGMENT_SHADER, fsSource);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`Highway shader failed to link: ${gl.getProgramInfoLog(program)}`);
  }
  const uniforms = new Map();
  const u = (name) => {
    if (!uniforms.has(name)) uniforms.set(name, gl.getUniformLocation(program, name));
    return uniforms.get(name);
  };
  return { program, u };
}

// A growable Float32Array filled once per frame.
class FloatBatch {
  constructor(stride, capacity = 256) {
    this.stride = stride;
    this.data = new Float32Array(stride * capacity);
    this.count = 0;
  }
  reset() {
    this.count = 0;
  }
  next() {
    if ((this.count + 1) * this.stride > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    return this.count++ * this.stride;
  }
}

// Shelf-packed texture pages. Cells are cropped to what was painted and
// padded so mipmaps don't bleed between them.
class SpriteAtlas {
  constructor(gl, size) {
    this.gl = gl;
    this.size = size;
    this.pages = [];
    this.records = new Map();
    this.pad = 6;
  }
  get(key) {
    return this.records.get(key);
  }
  // Adds the painted part of `source` (full size w x h). The record maps the
  // full rectangle to the cropped cell, so callers place it uncropped.
  add(key, source, crop = null) {
    const w = source.width;
    const h = source.height;
    const box = crop || { x: 0, y: 0, w, h };
    if (box.w <= 0 || box.h <= 0) {
      const empty = { empty: true };
      this.records.set(key, empty);
      return empty;
    }
    const cellW = box.w + this.pad * 2;
    const cellH = box.h + this.pad * 2;
    let page = this.pages[this.pages.length - 1];
    if (!page || !this._fits(page, cellW, cellH)) {
      page = this._newPage();
      if (!this._fits(page, cellW, cellH)) throw new Error("Highway sprite too large for the atlas");
    }
    if (page.x + cellW > this.size) {
      page.x = 0;
      page.y += page.rowH;
      page.rowH = 0;
    }
    const px = page.x + this.pad;
    const py = page.y + this.pad;
    page.ctx.drawImage(source, box.x, box.y, box.w, box.h, px, py, box.w, box.h);
    page.x += cellW;
    page.rowH = Math.max(page.rowH, cellH);
    page.dirty = true;
    const s = this.size;
    const record = {
      page: page.index,
      u0: px / s,
      v0: py / s,
      u1: (px + box.w) / s,
      v1: (py + box.h) / s,
      fx0: box.x / w,
      fy0: box.y / h,
      fx1: (box.x + box.w) / w,
      fy1: (box.y + box.h) / h,
    };
    this.records.set(key, record);
    return record;
  }
  _fits(page, cellW, cellH) {
    if (page.x + cellW <= this.size) return page.y + Math.max(page.rowH, cellH) <= this.size;
    return page.y + page.rowH + cellH <= this.size;
  }
  _newPage() {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = this.size;
    const page = {
      index: this.pages.length,
      canvas,
      ctx: canvas.getContext("2d"),
      tex: this.gl.createTexture(),
      x: 0,
      y: 0,
      rowH: 0,
      dirty: true,
    };
    this.pages.push(page);
    return page;
  }
  upload() {
    const gl = this.gl;
    for (const page of this.pages) {
      if (!page.dirty) continue;
      gl.bindTexture(gl.TEXTURE_2D, page.tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      page.dirty = false;
    }
  }
  dispose() {
    for (const page of this.pages) this.gl.deleteTexture(page.tex);
    this.pages = [];
    this.records.clear();
  }
}

// The painted part of a canvas: its alpha bounding box.
function paintedBox(canvas) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const { width: w, height: h } = canvas;
  const data = ctx.getImageData(0, 0, w, h).data;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (data[row + x * 4 + 3] > 1) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Whether this browser can run the WebGL highway. Checked once, on a canvas
// of its own, so a failure never costs a real canvas its 2D context.
let support = null;
export function webglHighwaySupported() {
  if (support !== null) return support;
  try {
    const canvas = document.createElement("canvas");
    // Software WebGL is slower than the canvas highway, so it doesn't count.
    const gl = canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    if (!gl) return (support = false);
    compileProgram(gl, BOARD_VS, BOARD_FS);
    compileProgram(gl, SHAPE_VS, SHAPE_FS);
    compileProgram(gl, SPRITE_VS, SPRITE_FS);
    compileProgram(gl, STRIP_VS, STRIP_FS);
    compileProgram(gl, FLAME_VS, FLAME_FS);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    support = true;
  } catch {
    support = false;
  }
  return support;
}

// ---------------------------------------------------------------- renderer

export class HighwayRendererGL {
  constructor(canvas, { lookAhead = 1.4, zMax = 1.75, hitEffects = true, effectProfile = "lite" } = {}) {
    this.canvas = canvas;
    this.kind = "webgl";
    this.instrument = "guitar";
    this.laneCount = LANE_COUNT;
    this.laneColors = LANE_COLORS;
    this.lookAhead = lookAhead;
    this.zMax = zMax;
    this.effectProfile = EFFECT_PROFILES[effectProfile] || EFFECT_PROFILES.lite;
    this.hitEffects = hitEffects;
    this.reduceMotion = false;
    // How hard the last kick lands, 0..1: kicks close together land softer.
    this._kickPower = 1;
    this.notes = [];
    // The Edit tabs' pointer preview: a note drawn faint where a click adds it.
    this._ghost = null;
    this._ghostAlpha = 1;
    this.maxSustainSeconds = 0;
    this._sustainLanes = new Set();
    this.hitFlash = new Map();
    this._particles = [];
    this._flames = [];
    this._starPhrases = [];
    this._soloPhrases = [];
    this._beatTimes = null;
    this._beatStrength = null;
    this._stemLook = null;
    this._stemLeaving = null;
    this._stemFade = STEM_FADE_MS;
    this._visNotes = [];
    this._visDepths = [];
    this._pistons = [];
    this._fretHeld = new Float64Array(8).fill(-1e9);
    this._cymbalHit = [];
    // Play mode (setPlayMode): notes carry live judgement in `note.play`.
    this.playMode = false;
    this._playHeld = null;
    this._playStar = null;
    this._overAt = -1e9;
    this._dpr = 1;
    // The 2D painters, borrowed to paint gems, frets and flames once.
    this._painter = Object.create(HighwayRenderer.prototype);
    this._scratch = document.createElement("canvas");
    this._lost = false;
    this._onLost = (event) => {
      event.preventDefault();
      this._lost = true;
    };
    this._onRestored = () => {
      this._lost = false;
      this._initGL();
      this.cssWidth = 0;
      this.resize();
    };
    canvas.addEventListener("webglcontextlost", this._onLost);
    canvas.addEventListener("webglcontextrestored", this._onRestored);
    this.gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!this.gl) throw new Error("WebGL2 unavailable");
    this._initGL();
    this.resize();
  }

  _initGL() {
    const gl = this.gl;
    this._board = compileProgram(gl, BOARD_VS, BOARD_FS);
    this._shape = compileProgram(gl, SHAPE_VS, SHAPE_FS);
    this._sprite = compileProgram(gl, SPRITE_VS, SPRITE_FS);
    this._strip = compileProgram(gl, STRIP_VS, STRIP_FS);
    this._flame = compileProgram(gl, FLAME_VS, FLAME_FS);
    const corners = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    this._cornerBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this._cornerBuf);
    gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);

    const instanced = (prog, layout, stride) => {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const corner = gl.getAttribLocation(prog.program, "aCorner");
      gl.bindBuffer(gl.ARRAY_BUFFER, this._cornerBuf);
      gl.enableVertexAttribArray(corner);
      gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      let offset = 0;
      for (const [name, size] of layout) {
        const loc = gl.getAttribLocation(prog.program, name);
        if (loc >= 0) {
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offset * 4);
          gl.vertexAttribDivisor(loc, 1);
        }
        offset += size;
      }
      gl.bindVertexArray(null);
      return { vao, buf };
    };
    this._shapeVao = instanced(this._shape, [["aRect", 4], ["aParams", 4], ["aC0", 4], ["aC1", 4], ["aC2", 4], ["aExtra", 4]], 24);
    this._spriteVao = instanced(this._sprite, [["aDst", 4], ["aUvA", 4], ["aUvB", 4], ["aAM", 4]], 16);
    this._flameVao = instanced(this._flame, [["aRect", 4], ["aColor", 4], ["aParams", 4]], 12);

    this._boardVao = gl.createVertexArray();
    gl.bindVertexArray(this._boardVao);
    const bc = gl.getAttribLocation(this._board.program, "aCorner");
    gl.bindBuffer(gl.ARRAY_BUFFER, this._cornerBuf);
    gl.enableVertexAttribArray(bc);
    gl.vertexAttribPointer(bc, 2, gl.FLOAT, false, 0, 0);

    this._stripVao = gl.createVertexArray();
    gl.bindVertexArray(this._stripVao);
    this._stripBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this._stripBuf);
    let offset = 0;
    for (const [name, size] of [["aPos", 2], ["aColor", 4], ["aCoord", 2], ["aParams", 4]]) {
      const loc = gl.getAttribLocation(this._strip.program, name);
      if (loc >= 0) {
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 12 * 4, offset * 4);
      }
      offset += size;
    }
    gl.bindVertexArray(null);

    this._shapes = new FloatBatch(24);
    this._sprites = new FloatBatch(16);
    this._verts = new FloatBatch(12, 1024);
    this._flameBatch = new FloatBatch(12, 64);
    this._commands = [];
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    this._atlas?.dispose?.();
    this._atlas = new SpriteAtlas(gl, Math.min(2048, maxTex));
    this._atlasKey = "";
  }

  dispose() {
    this.canvas.removeEventListener("webglcontextlost", this._onLost);
    this.canvas.removeEventListener("webglcontextrestored", this._onRestored);
    this._atlas?.dispose();
  }

  // ------------------------------------------------------------ settings

  setReduceMotion(on) {
    this.reduceMotion = !!on;
    if (this.reduceMotion) this.clearEffects();
  }

  setEffectProfile(profile) {
    this.effectProfile = EFFECT_PROFILES[profile] || EFFECT_PROFILES.lite;
  }

  clearEffects() {
    this.hitFlash.clear();
    this._particles.length = 0;
    this._flames.length = 0;
  }

  setLookAhead(seconds) {
    this.lookAhead = Math.max(0.4, seconds);
    this.resize();
  }

  setPerspective(zMax) {
    this.zMax = Math.max(0.5, zMax);
    this.resize();
  }

  setInstrument(instrument) {
    const next = instrument === "drums" ? "drums" : "guitar";
    if (next === this.instrument) return;
    this.instrument = next;
    this.laneCount = next === "drums" ? DRUM_COLORS.length : LANE_COUNT;
    this.laneColors = next === "drums" ? DRUM_COLORS : LANE_COLORS;
    this.cssWidth = 0;
    this.resize();
    this._prewarm();
  }

  // Play mode: the notes are judged by a play session, so nothing is struck on
  // its own. `held` is the session's live heldLanes (fret lights follow it).
  setPlayMode(on, held = null) {
    this.playMode = !!on;
    this._playHeld = on ? held : null;
    this._playStar = null;
    this._overAt = -1e9;
    this.clearEffects();
    this._prewarm();
  }

  // Star power on/off in play mode (the highway's wash follows it).
  setPlayStar(on, songTime = 0) {
    if (on) this._playStar = PLAY_STAR_ON;
    else if (this._playStar === PLAY_STAR_ON) this._playStar = [{ start: -1e6, end: songTime }];
  }

  // A wrong strum or pad: the strike line flashes red for a moment.
  flashOverstrum(songTime) {
    this._overAt = songTime;
  }

  _starList() {
    return this.playMode ? this._playStar || NO_PHRASES : this._starPhrases;
  }

  flashLane(lane, songTime, cymbal) {
    if (lane === "kick") {
      // A run of fast kicks lands softer, so it pulses instead of flickering.
      const prev = this.hitFlash.get("kick");
      const gap = prev !== undefined && songTime > prev ? songTime - prev : 1;
      this._kickPower = 0.35 + 0.65 * smoothstep(0.08, 0.3, gap);
    }
    this.hitFlash.set(lane, songTime);
    if (lane === "kick") {
      if (this.instrument === "drums" && this.hitEffects && !this.reduceMotion) this._spawnKickBurst(songTime);
      return;
    }
    if (this.instrument === "drums") this._cymbalHit[lane] = cymbal === undefined ? this._hitsCymbal(lane, songTime) : !!cymbal;
    if (this.hitEffects && !this.reduceMotion) {
      this._spawnHitBurst(lane, songTime);
      this._spawnFlame(lane, songTime);
    }
  }

  // Whether the drum note on `lane` at `time` is a cymbal.
  _hitsCymbal(lane, time) {
    const notes = this.notes || [];
    for (let i = lowerBound(notes, time - 0.002, "time"); i < notes.length && notes[i].time <= time + 0.002; i++) {
      if (notes[i].frets?.includes(lane)) return !!notes[i].cymbals?.includes(lane);
    }
    return false;
  }

  // Edit tabs: the note under a point, and the notes to ring.
  hitTestNotes(x, y) {
    return pickDrumGem(this, x, y);
  }

  setMarkedNotes(list) {
    this._drumMarks = drumMarks(list);
  }

  setGhost(note) {
    this._ghost = note || null;
  }

  setNotes(notes) {
    this.notes = notes;
    this.maxSustainSeconds = notes.reduce((max, n) => Math.max(max, Math.max(0, (n.endTime || n.time) - n.time)), 0);
    this._prewarm();
  }

  // `strengths` (optional, same length): 2 marks the first beat of a bar.
  setBeatTimes(times, strengths = null) {
    this._beatTimes = times;
    this._beatStrength = strengths;
  }

  setStarPhrases(phrases) {
    this._starPhrases = phrases || [];
  }

  setSoloPhrases(phrases) {
    this._soloPhrases = (phrases || [])
      .map((phrase) => ({ start: Number(phrase.start), end: Number(phrase.end) }))
      .filter((phrase) => Number.isFinite(phrase.start) && Number.isFinite(phrase.end) && phrase.end > phrase.start)
      .sort((a, b) => a.start - b.start);
  }

  setStemGraph(graph, offsetSeconds = 0, style = "ribbon", wave = null) {
    const next = graph ? { graph, offset: Number(offsetSeconds) || 0, style, wave: wave || null, at: 0 } : null;
    const current = this._stemLook;
    if (current && next && current.graph === next.graph && current.style === next.style) {
      current.offset = next.offset;
      current.wave = next.wave;
      return;
    }
    if (!current && !next) return;
    const now = performance.now();
    const fade = this.reduceMotion ? 0 : STEM_FADE_MS;
    this._stemLeaving = current && fade ? { ...current, from: this._stemFadeIn(current, now), at: now } : null;
    if (next) next.at = now;
    this._stemLook = next;
    this._stemFade = fade;
  }

  stemFading(now = performance.now()) {
    const look = this._stemLeaving || this._stemLook;
    return !!look && !!this._stemFade && now - look.at < this._stemFade;
  }

  _stemFadeIn(look, now) {
    if (!this._stemFade) return 1;
    return Math.max(0, Math.min(1, (now - look.at) / this._stemFade));
  }

  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w === this.cssWidth && h === this.cssHeight && dpr === this._dpr &&
        this.proj?.lookAhead === this.lookAhead && this._projectionZ === this.zMax) return;
    this.cssWidth = w;
    this.cssHeight = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this._dpr = dpr;
    this.proj = createProjection(w, h, this.lookAhead, this.zMax, this.laneCount);
    this._projectionZ = this.zMax;
    // Sprites are painted at the size they show at the strike line; a big
    // enough change repaints them.
    const strikeR = this.proj.gemRadiusNear * this.proj.project(0).scale * dpr;
    const gemR = Math.max(24, Math.min(128, Math.round(strikeR / 8) * 8));
    const key = `${gemR}|${Math.round(strikeR)}`;
    if (key !== this._atlasKey) {
      this._atlas.dispose();
      this._atlasKey = key;
      this._gemR = gemR;
      this._buttonR = strikeR;
      this._prewarm();
    }
  }

  // ------------------------------------------------------------ sprites

  _paint(width, height, paint) {
    const c = this._scratch;
    c.width = Math.max(1, Math.ceil(width));
    c.height = Math.max(1, Math.ceil(height));
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    const painter = this._painter;
    painter.ctx = ctx;
    paint(ctx, painter);
    return c;
  }

  _gemSprite(color, kind, star, frame = 0) {
    const key = `gem|${color}|${kind}|${star ? 1 : 0}|${frame}`;
    const found = this._atlas.get(key);
    if (found) return found;
    const R = this._gemR;
    const half = R * 2;
    const canvas = this._paint(half * 2, half * 2, (ctx, painter) => {
      const drum = kind === "tom" || kind === "cymbal";
      if (drum) painter._paintDrumGem(half, half, R, color, kind, star);
      else if (star) painter._drawStarGem(half, half, R, color, kind, (frame / STAR_FRAMES) * STAR_PERIOD);
      else painter._paintGem(half, half, R, color, kind);
    });
    return this._atlas.add(key, canvas, paintedBox(canvas));
  }

  // A fret's socket ("base") or its top ("top", "top-lit", "glow"); on drums
  // a pad's tray ("pad-base") or the pad ("pad-top", "pad-top-lit", "pad-glow").
  _buttonSprite(lane, variant) {
    const key = `btn|${this.instrument}|${lane}|${variant}`;
    const found = this._atlas.get(key);
    if (found) return found;
    const r = this._buttonR;
    const half = Math.ceil(r * 2.75);
    const color = this.laneColors[lane];
    const canvas = this._paint(half * 2, half * 2, (ctx) => {
      if (variant === "ribs") paintPadRibs(ctx, half, half, r);
      else if (variant === "base") paintFretBase(ctx, half, half, r);
      else if (variant === "pad-base") paintDrumPadBase(ctx, half, half, r);
      else if (variant.startsWith("pad")) paintDrumPadTop(ctx, half, half, r, color, variant !== "pad-top", variant === "pad-glow" ? 1 : 0);
      else paintFretTop(ctx, half, half, r, color, variant !== "top", variant === "glow" ? 1 : 0);
    });
    const record = this._atlas.add(key, canvas, paintedBox(canvas));
    record.half = half / this._dpr;
    return record;
  }

  // Paints every gem the chart will need up front, so nothing is painted
  // mid-song (a star gem is a dozen frames).
  _prewarm() {
    if (!this._gemR) return;
    const seen = new Set();
    for (const note of this.notes) {
      if (note.open) continue;
      for (const lane of note.frets || []) {
        const drum = this.instrument === "drums";
        const kind = drum ? (note.cymbals?.includes(lane) ? "cymbal" : "tom") : note.kind || "strum";
        const color = this.laneColors[lane];
        if (!color) continue;
        const key = `${color}|${kind}|${note.star ? 1 : 0}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (note.star && !drum) for (let f = 0; f < STAR_FRAMES; f++) this._gemSprite(color, kind, true, f);
        else this._gemSprite(color, kind, !!note.star, 0);
        if (this.playMode) this._gemSprite(MISS_COLOR, kind, false, 0);
      }
    }
    for (let lane = 0; lane < this.laneCount; lane++) {
      for (const v of this.instrument === "drums" ? ["pad-base", "pad-top", "pad-top-lit", "pad-glow"] : ["base", "top", "top-lit", "glow"]) this._buttonSprite(lane, v);
      if (this.instrument === "drums") this._buttonSprite(0, "ribs");
    }
  }

  // ------------------------------------------------------------ batching

  _command(type, blend, extra = null) {
    const last = this._commands[this._commands.length - 1];
    const batch = type === "shape" ? this._shapes : type === "sprite" ? this._sprites : type === "flame" ? this._flameBatch : this._verts;
    if (last && last.type === type && last.blend === blend && (type !== "sprite" || last.page === extra)) return last;
    const cmd = { type, blend, page: extra, first: batch.count, count: 0, mode: 0 };
    this._commands.push(cmd);
    return cmd;
  }

  // A rounded rect or ellipse with a three-stop gradient. Colors are
  // [r, g, b, a] in 0..1.
  _shapeAt(x, y, w, h, o, blend = "normal") {
    if (!(w > 0 && h > 0)) return;
    const cmd = this._command("shape", blend);
    const i = this._shapes.next();
    const d = this._shapes.data;
    const c0 = o.c0;
    const c1 = o.c1 || c0;
    const c2 = o.c2 || c1;
    const alpha = o.alpha ?? 1;
    d[i] = x; d[i + 1] = y; d[i + 2] = w; d[i + 3] = h;
    d[i + 4] = o.radius || 0; d[i + 5] = o.ellipse ? 1 : 0; d[i + 6] = o.grad || 0; d[i + 7] = o.sideFade || 0;
    d[i + 8] = c0[0]; d[i + 9] = c0[1]; d[i + 10] = c0[2]; d[i + 11] = c0[3] * alpha;
    d[i + 12] = c1[0]; d[i + 13] = c1[1]; d[i + 14] = c1[2]; d[i + 15] = c1[3] * alpha;
    d[i + 16] = c2[0]; d[i + 17] = c2[1]; d[i + 18] = c2[2]; d[i + 19] = c2[3] * alpha;
    d[i + 20] = o.mid ?? 0.5; d[i + 21] = o.endFade || 0; d[i + 22] = o.ring || 0; d[i + 23] = 0;
    cmd.count++;
  }

  // Places a sprite by its full (uncropped) rectangle.
  _spriteAt(rec, x, y, w, h, alpha = 1, blend = "normal", recB = null, mix = 0, angle = 0) {
    if (!rec || rec.empty || alpha <= 0) return;
    const cmd = this._command("sprite", blend, rec.page);
    const i = this._sprites.next();
    const d = this._sprites.data;
    d[i] = x + rec.fx0 * w;
    d[i + 1] = y + rec.fy0 * h;
    d[i + 2] = (rec.fx1 - rec.fx0) * w;
    d[i + 3] = (rec.fy1 - rec.fy0) * h;
    d[i + 4] = rec.u0; d[i + 5] = rec.v0; d[i + 6] = rec.u1; d[i + 7] = rec.v1;
    const b = recB && !recB.empty && recB.page === rec.page ? recB : rec;
    d[i + 8] = b.u0; d[i + 9] = b.v0; d[i + 10] = b.u1; d[i + 11] = b.v1;
    d[i + 12] = alpha; d[i + 13] = b === rec ? 0 : mix; d[i + 14] = angle; d[i + 15] = 0;
    cmd.count++;
  }

  _vertex(x, y, color, alpha, across, scale, mode, held, phase, tail) {
    const i = this._verts.next();
    const d = this._verts.data;
    d[i] = x; d[i + 1] = y;
    d[i + 2] = color[0]; d[i + 3] = color[1]; d[i + 4] = color[2]; d[i + 5] = alpha;
    d[i + 6] = across; d[i + 7] = scale;
    d[i + 8] = mode; d[i + 9] = held; d[i + 10] = phase; d[i + 11] = tail;
  }

  // Two triangles; corners in order near-left, near-right, far-right, far-left.
  _quad(corners, color, alphas, mode = 0, held = 0, phase = 0, tail = 0, blend = "normal") {
    const cmd = this._command("strip", blend);
    const order = [0, 1, 2, 0, 2, 3];
    for (const k of order) {
      const c = corners[k];
      this._vertex(c[0], c[1], color, alphas[k], c[2] ?? 0, c[3] ?? 1, mode, held, phase, tail);
    }
    cmd.count += 6;
  }

  // ------------------------------------------------------------ frame

  draw(songTime) {
    if (this._lost) return;
    const gl = this.gl;
    const p = this.proj;
    this._commands.length = 0;
    this._shapes.reset();
    this._sprites.reset();
    this._verts.reset();
    this._flameBatch.reset();

    this._commands.push({ type: "board", mode: 0 });
    this._drawStemGraph(songTime);
    const kickAt = this.hitFlash.get("kick");
    this._kickSince = this.instrument === "drums" && kickAt !== undefined ? songTime - kickAt : -1;
    this._drawStrikePlate(songTime);
    if (this._kickSince >= 0) this._drawKickWave();
    const count = this._collectVisibleNotes(songTime);
    for (let i = count - 1; i >= 0; i--) this._drawSustain(this._visNotes[i], this._visDepths[i], songTime);
    this._drawStrikeZone(songTime);
    this._drawFlames(songTime);
    this._drawPistons();
    if (this._kickSince >= 0) this._drawKickFlash();
    for (let i = count - 1; i >= 0; i--) this._drawHead(this._visNotes[i], this._visDepths[i], songTime);
    if (this._ghost) {
      this._ghostAlpha = GHOST_ALPHA;
      this._drawHead(this._ghost, p.depthForTime(this._ghost.time, songTime), songTime);
      this._ghostAlpha = 1;
    }
    this._commands.push({ type: "board", mode: 1 });
    this._drawParticles(songTime);

    this._atlas.upload();
    // A kick punch dips the whole view for a moment.
    this._shift = Math.round(this._kickPunch() * this._dpr) / this._dpr;
    gl.viewport(0, -Math.round(this._shift * this._dpr), this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);

    const upload = (vao, batch) => {
      if (!batch.count) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, vao);
      gl.bufferData(gl.ARRAY_BUFFER, batch.data.subarray(0, batch.count * batch.stride), gl.STREAM_DRAW);
    };
    upload(this._shapeVao.buf, this._shapes);
    upload(this._spriteVao.buf, this._sprites);
    upload(this._stripBuf, this._verts);
    upload(this._flameVao.buf, this._flameBatch);

    const size = [p.width, p.height];
    for (const cmd of this._commands) {
      if (cmd.blend === "add") gl.blendFunc(gl.ONE, gl.ONE);
      else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (cmd.type === "board") this._runBoard(cmd.mode, songTime);
      else if (cmd.type === "shape") {
        if (!cmd.count) continue;
        const prog = this._shape;
        gl.useProgram(prog.program);
        gl.uniform2f(prog.u("uSize"), size[0], size[1]);
        gl.uniform1f(prog.u("uDpr"), this._dpr);
        gl.bindVertexArray(this._shapeVao.vao);
        this._bindInstances(this._shapeVao.buf, this._shape, [["aRect", 4], ["aParams", 4], ["aC0", 4], ["aC1", 4], ["aC2", 4], ["aExtra", 4]], 24, cmd.first);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, cmd.count);
      } else if (cmd.type === "sprite") {
        if (!cmd.count) continue;
        const prog = this._sprite;
        gl.useProgram(prog.program);
        gl.uniform2f(prog.u("uSize"), size[0], size[1]);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this._atlas.pages[cmd.page].tex);
        gl.uniform1i(prog.u("uTex"), 0);
        gl.bindVertexArray(this._spriteVao.vao);
        this._bindInstances(this._spriteVao.buf, this._sprite, [["aDst", 4], ["aUvA", 4], ["aUvB", 4], ["aAM", 4]], 16, cmd.first);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, cmd.count);
      } else if (cmd.type === "flame") {
        if (!cmd.count) continue;
        const prog = this._flame;
        gl.useProgram(prog.program);
        gl.uniform2f(prog.u("uSize"), size[0], size[1]);
        gl.uniform1f(prog.u("uTime"), songTime);
        gl.bindVertexArray(this._flameVao.vao);
        this._bindInstances(this._flameVao.buf, this._flame, [["aRect", 4], ["aColor", 4], ["aParams", 4]], 12, cmd.first);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, cmd.count);
      } else if (cmd.type === "strip") {
        if (!cmd.count) continue;
        const prog = this._strip;
        gl.useProgram(prog.program);
        gl.uniform2f(prog.u("uSize"), size[0], size[1]);
        gl.uniform1f(prog.u("uZMax"), this.zMax);
        gl.uniform1f(prog.u("uSong"), songTime);
        gl.uniform1f(prog.u("uMotion"), this.reduceMotion ? 0 : 1);
        gl.bindVertexArray(this._stripVao);
        gl.drawArrays(gl.TRIANGLES, cmd.first, cmd.count);
      }
    }
    gl.bindVertexArray(null);
  }

  // Points the instance attributes at a command's first instance.
  _bindInstances(buf, prog, layout, stride, first) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    let offset = 0;
    for (const [name, size] of layout) {
      const loc = gl.getAttribLocation(prog.program, name);
      if (loc >= 0) gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, (first * stride + offset) * 4);
      offset += size;
    }
  }

  _runBoard(mode, songTime) {
    const gl = this.gl;
    const p = this.proj;
    const prog = this._board;
    gl.useProgram(prog.program);
    gl.uniform2f(prog.u("uSize"), p.width, p.height);
    const far = p.project(1);
    const bottomHalf = p.halfWidthNear * p.scaleForY(p.height) * (1 + RAIL) + 2;
    const y1 = mode === 1 ? p.horizonY + (p.strikeY - p.horizonY) * 0.3 : p.height;
    gl.uniform4f(prog.u("uRect"), p.centerX - bottomHalf, far.y - 1, p.centerX + bottomHalf, y1);
    gl.uniform2f(prog.u("uDev"), this.canvas.width, this.canvas.height);
    gl.uniform1f(prog.u("uShift"), this._shift);
    gl.uniform1f(prog.u("uDpr"), this._dpr);
    gl.uniform4f(prog.u("uProj"), p.centerX, p.horizonY, p.strikeY, p.scaleFar);
    gl.uniform4f(prog.u("uProj2"), p.halfWidthNear, this.laneCount, this.zMax, p.lookAhead);
    gl.uniform1f(prog.u("uSong"), songTime);
    gl.uniform1f(prog.u("uHeight"), p.height);
    gl.uniform1i(prog.u("uMode"), mode);
    gl.uniform1f(prog.u("uStrikeR"), p.gemRadiusNear * p.project(0).scale);
    if (mode === 0) {
      const lanes = new Float32Array(15);
      for (let i = 0; i < 5; i++) {
        const c = rgb(this.laneColors[i] || "#000000");
        lanes.set(c, i * 3);
      }
      gl.uniform3fv(prog.u("uLane"), lanes);
      this._beatUniforms(prog, songTime);
      this._soloUniforms(prog, songTime);
      this._starUniforms(prog, songTime);
    }
    gl.bindVertexArray(this._boardVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _beatUniforms(prog, songTime) {
    const gl = this.gl;
    const p = this.proj;
    const beats = this._beatTimes;
    const out = (this._beatBuf ||= new Float32Array(MAX_BEATS * 4));
    let n = 0;
    if (beats?.length) {
      const start = lowerBound(beats, songTime - p.lookAhead * 0.25);
      const end = lowerBound(beats, songTime + p.lookAhead * 1.05);
      for (let i = start; i < end && n < MAX_BEATS; i++) {
        out[n * 4] = beats[i];
        out[n * 4 + 1] = this._beatStrength ? this._beatStrength[i] || 1 : 1;
        n++;
      }
    }
    gl.uniform4fv(prog.u("uBeat"), out);
    gl.uniform1i(prog.u("uBeatN"), n);
  }

  _soloUniforms(prog, songTime) {
    const gl = this.gl;
    const p = this.proj;
    const out = (this._soloBuf ||= new Float32Array(MAX_SOLOS * 4));
    let n = 0;
    const from = songTime - p.lookAhead * 0.3;
    const to = songTime + p.lookAhead * 1.1;
    for (const phrase of this._soloPhrases) {
      if (phrase.end < from) continue;
      if (phrase.start > to || n >= MAX_SOLOS) break;
      const active = songTime >= phrase.start && songTime < phrase.end;
      out[n * 4] = phrase.start;
      out[n * 4 + 1] = phrase.end;
      out[n * 4 + 2] = active ? (this.reduceMotion ? 0.5 : 0.5 + 0.5 * Math.sin(songTime * 7)) : -1;
      n++;
    }
    gl.uniform4fv(prog.u("uSolo"), out);
    gl.uniform1i(prog.u("uSoloN"), n);
  }

  // Star power at the strike line, 0..1: on for the phrase, fading after.
  _starAtStrike(songTime) {
    let amount = 0;
    for (const ph of this._starList()) {
      if (ph.start > songTime) break;
      if (songTime < ph.end) amount = 1;
      else if (songTime < ph.end + STAR_FADE_OUT) amount = Math.max(amount, 1 - (songTime - ph.end) / STAR_FADE_OUT);
    }
    return amount;
  }

  _starUniforms(prog, songTime) {
    const gl = this.gl;
    let phrase = null;
    for (const ph of this._starList()) {
      if (ph.start > songTime) break;
      if (songTime < ph.end + STAR_FADE_OUT) phrase = ph;
    }
    if (!phrase) {
      gl.uniform4f(prog.u("uStar"), 0, 0, 0, 0);
      return;
    }
    const pulse = this.reduceMotion ? 0.2 : 0.16 + 0.07 * Math.sin(songTime * 9);
    gl.uniform4f(prog.u("uStar"), this.reduceMotion ? -100 : phrase.start, phrase.end, pulse, 1);
  }

  // ------------------------------------------------------------ stems

  _drawStemGraph(songTime) {
    const now = performance.now();
    const leaving = this._stemLeaving;
    if (leaving) {
      const alpha = leaving.from * (1 - this._stemFadeIn(leaving, now));
      if (alpha > 0) this._drawStemLayer(leaving, alpha, songTime);
      else this._stemLeaving = null;
    }
    if (this._stemLook) this._drawStemLayer(this._stemLook, this._stemFadeIn(this._stemLook, now), songTime);
  }

  _drawStemLayer(look, alpha, songTime) {
    if (alpha <= 0) return;
    const g = look.graph;
    const p = this.proj;
    this._stemOffset = look.offset;
    this._stemAlpha = alpha;
    const fs = g.frameSeconds;
    const first = Math.max(0, Math.floor((songTime - p.lookAhead * 0.2 + look.offset) / fs));
    const last = Math.min(g.nFrames - 1, Math.ceil((songTime + p.lookAhead + look.offset) / fs));
    if (last < first) return;
    const style = look.style;
    if (style === "bars" || style === "finebars") this._stemBars(g, look.wave, songTime, first, last, barSecondsFor(style));
    else if (style === "pulses") {
      const rows = [];
      for (let f = first; f <= last; f++) {
        const row = this._stemRow(g, f, songTime);
        if (row) rows.push(row.y, row.half * (0.008 + 0.06 * Math.pow(g.level[f], 1.2)));
      }
      this._stemShape(g.color, rows, { fill: 0.55, edge: 0 });
      this._stemHits(g, songTime, first, last, { min: 0.12, width: 0.85, height: 1.2, core: true });
    } else if (style === "wave" && look.wave) {
      const w = look.wave;
      const i0 = Math.max(0, Math.floor((songTime - p.lookAhead * 0.2 + w.offset) * w.rate));
      const i1 = Math.min(w.peaks.length - 1, Math.ceil((songTime + p.lookAhead + w.offset) * w.rate));
      const rows = [];
      for (let i = i0; i <= i1; i++) {
        const row = this._stemRowAt(i / w.rate - w.offset, songTime);
        if (row) rows.push(row.y, row.half * (0.01 + 0.66 * w.peaks[i]));
      }
      this._stemShape(g.color, rows, { fill: 0.42, edge: 0.7, edgeWidth: 1 });
    } else {
      const rows = [];
      for (let f = first; f <= last; f++) {
        const row = this._stemRow(g, f, songTime);
        if (row) rows.push(row.y, row.half * (0.02 + 0.62 * Math.pow(g.level[f], 1.5)));
      }
      this._stemShape(g.color, rows);
      this._stemHits(g, songTime, first, last);
    }
  }

  _stemRowAt(seconds, songTime) {
    const p = this.proj;
    const d = p.depthForTime(seconds, songTime);
    const { scale, y } = p.project(Math.min(1, d));
    if (scale <= 0) return null;
    return { y, half: p.halfWidthNear * scale, d };
  }

  _stemRow(g, f, songTime) {
    return this._stemRowAt(f * g.frameSeconds - this._stemOffset, songTime);
  }

  // A mirrored shape down the middle of the board, soft fill and a brighter
  // edge toward the strike line. rows: [y0, halfWidth0, y1, halfWidth1, ...].
  _stemShape(hex, rows, { fill = 0.3, edge = 0.85, edgeWidth = 1.5 } = {}) {
    if (rows.length < 4) return;
    const p = this.proj;
    const c = rgb(hex);
    const far = p.project(1).y;
    const span = p.strikeY - far;
    const fillAt = (y) => {
      const k = Math.max(0, Math.min(1, (y - far) / span));
      return (k < 0.6 ? fill * (0.15 + (0.65 - 0.15) * (k / 0.6)) : fill * (0.65 + 0.35 * ((k - 0.6) / 0.4))) * this._stemAlpha;
    };
    const edgeAt = (y) => {
      const k = Math.max(0, Math.min(1, (y - far) / span));
      return edge * (0.18 + 0.82 * k) * this._stemAlpha;
    };
    const cx = p.centerX;
    for (let i = 0; i + 3 < rows.length; i += 2) {
      const y0 = rows[i], w0 = rows[i + 1], y1 = rows[i + 2], w1 = rows[i + 3];
      const a0 = fillAt(y0), a1 = fillAt(y1);
      this._quad([[cx - w0, y0], [cx + w0, y0], [cx + w1, y1], [cx - w1, y1]], c, [a0, a0, a1, a1]);
    }
    if (!edge) return;
    const hw = edgeWidth / 2;
    for (const sign of [-1, 1]) {
      for (let i = 0; i + 3 < rows.length; i += 2) {
        const x0 = cx + sign * rows[i + 1], y0 = rows[i];
        const x1 = cx + sign * rows[i + 3], y1 = rows[i + 2];
        let nx = -(y1 - y0), ny = x1 - x0;
        const len = Math.hypot(nx, ny) || 1;
        nx = (nx / len) * hw;
        ny = (ny / len) * hw;
        const a0 = edgeAt(y0), a1 = edgeAt(y1);
        this._quad([[x0 - nx, y0 - ny], [x0 + nx, y0 + ny], [x1 + nx, y1 + ny], [x1 - nx, y1 - ny]], c, [a0, a0, a1, a1]);
      }
    }
  }

  _stemHits(g, songTime, first, last, { min = 0.15, width = 1, height = 1, core = false } = {}) {
    const p = this.proj;
    const hc = shadeRgb(rgb(g.color), 0.35);
    const coreC = hc.map((v) => Math.min(1, v + 40 / 255));
    for (let f = first; f <= last; f++) {
      const k = g.onset[f];
      if (k < min) continue;
      const row = this._stemRow(g, f, songTime);
      if (!row) continue;
      const near = Math.max(0, Math.min(1, 1 - row.d));
      const w = row.half * (0.3 + 0.55 * k) * width;
      const h = Math.max(2, 7 * (row.half / p.halfWidthNear) * (0.45 + 0.55 * k) * height);
      const a = (0.3 + 0.6 * k) * (0.3 + 0.7 * near) * this._stemAlpha;
      this._shapeAt(p.centerX - w, row.y - h / 2, w * 2, h, {
        ellipse: true, grad: 1, c0: rgba(hc, 0), c1: rgba(hc, 1), c2: rgba(hc, 0), alpha: a,
      }, "add");
      if (core) {
        const cw = w * 0.42;
        const ch = Math.max(1.5, h * 0.42);
        const ca = (0.45 + 0.55 * k) * (0.35 + 0.65 * near) * this._stemAlpha;
        this._shapeAt(p.centerX - cw, row.y - ch / 2, cw * 2, ch, { radius: ch / 2, c0: rgba(coreC, 1), alpha: ca }, "add");
      }
    }
  }

  _stemBars(g, wave, songTime, first, last, barSeconds) {
    const p = this.proj;
    const c = rgb(g.color);
    if (!wave) {
      const STEP = 2;
      const start = first - (first % STEP);
      for (let f = start; f <= last; f += STEP) {
        const a = this._stemRow(g, f, songTime);
        const z = this._stemRow(g, f + STEP, songTime);
        if (!a || !z) continue;
        let level = 0;
        for (let i = f; i < f + STEP && i < g.nFrames; i++) level = Math.max(level, g.level[i]);
        if (level < 0.04) continue;
        const span = a.y - z.y;
        const h = span * 0.62;
        if (h < 0.4) continue;
        const half = (a.half + z.half) / 2;
        const w = half * (0.04 + 0.6 * Math.pow(level, 1.4));
        const near = Math.max(0, Math.min(1, 1 - a.d));
        const alpha = (0.22 + 0.5 * level) * (0.35 + 0.65 * near) * this._stemAlpha;
        this._shapeAt(p.centerX - w, z.y + (span - h) / 2, w * 2, h, { radius: Math.min(h / 2, w), c0: rgba(c, 1), alpha });
      }
      return;
    }
    const bars = stemBars(wave, songTime - p.lookAhead * 0.2, songTime + p.lookAhead, barSeconds);
    for (const bar of bars) {
      const a = this._stemRowAt(bar.start, songTime);
      const z = this._stemRowAt(bar.end, songTime);
      if (!a || !z) continue;
      const span = a.y - z.y;
      if (span < 0.3) continue;
      const h = span < 3 ? span : span * 0.66;
      const half = (a.half + z.half) / 2;
      const w = half * (0.015 + 0.64 * bar.value);
      const f = Math.round((bar.start + this._stemOffset) / g.frameSeconds);
      const hit = f >= 0 && f < g.nFrames ? Math.max(g.onset[f], g.onset[f - 1] || 0) : 0;
      const near = Math.max(0, Math.min(1, 1 - a.d));
      const lift = Math.min(1, hit * 1.2) * 0.5;
      const alpha = (0.28 + 0.45 * bar.value + 0.2 * hit) * (0.4 + 0.6 * near) * this._stemAlpha;
      this._shapeAt(p.centerX - w, z.y + (span - h) / 2, w * 2, h, {
        radius: h >= 3 ? Math.min(h / 2, w, 3) : 0, c0: rgba(shadeRgb(c, lift), 1), alpha,
      });
    }
  }

  // ------------------------------------------------------------ strike zone

  // The deck the frets sit on: a raised dark bar across the board with a lit
  // back edge and a front face, so it reads as a solid piece with depth.
  _drawStrikePlate(songTime) {
    const p = this.proj;
    const { scale, y } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const half = p.halfWidthNear * scale;
    const pool = [140 / 255, 175 / 255, 1];
    this._shapeAt(p.centerX - half * 1.25, y - r * 2.6, half * 2.5, r * 5.2, {
      ellipse: true, grad: 2, c0: rgba(pool, 0.12), c1: rgba(pool, 0.04), c2: rgba(pool, 0), mid: 0.55,
    });
    // Every piece follows the board's edges, so the deck fits between the rails.
    const top = y - r * 0.66;
    // Deep enough that each fret's socket and shadow sit on the deck.
    const front = y + r * DECK_FRONT;
    const faceH = Math.max(3, r * 0.3);
    const black = [0, 0, 0];
    const drums = this.instrument === "drums";
    // A soft shadow the deck casts toward the player.
    if (!drums) this._band(front, front + faceH + r * 0.5, black, 0.55, black, 0);
    // Top surface: lit at the back, darker toward the front.
    const back = [28 / 255, 36 / 255, 52 / 255];
    const mid = [14 / 255, 19 / 255, 29 / 255];
    const near = [8 / 255, 11 / 255, 17 / 255];
    const split = top + (front - top) * 0.35;
    this._archK = drums ? r * 0.15 : 0;

    this._archHalf = half;
    const band = drums ? this._archBand.bind(this) : this._band.bind(this);
    band(top, split, back, 0.96, mid, 0.97);
    if (!drums) band(split, front, mid, 0.97, near, 0.98);
    if (drums) {
      // On drums the pads sit flush in an arched bar, high in the middle and
      // bending down toward its ends: a dark recess, a chrome rim under the
      // pads, and a gunmetal front that falls into shadow.
      // The bar runs on past the rails, under the kick caps, and its ends
      // are rounded off.
      const rim = y + r * 0.58;
      band(split, rim, [10 / 255, 13 / 255, 19 / 255], 0.98, [3 / 255, 4 / 255, 6 / 255], 1);
      const over = p.halfWidthNear * scale * RAIL + r * 0.75;
      const H = r * 1.0;
      const ends = { top: rim, bottom: rim + H };
      const bar = (a, b, c0, c1) => this._archBand(rim + H * a, rim + H * b, c0, 1, c1, 1, "normal", over, ends);
      this._archBand(rim + H, rim + H + r * 0.45, black, 0.5, black, 0, "normal", over - r * 0.25);
      // A bright lip, the grey top, a lit edge, the grey front, a dark
      // groove, a second chrome band, then the dark underside.
      bar(0, 0.04, [0.8, 0.84, 0.9], [0.96, 0.98, 1]);
      bar(0.04, 0.28, [0.36, 0.39, 0.44], [0.22, 0.24, 0.28]);
      bar(0.28, 0.31, [0.62, 0.66, 0.72], [0.4, 0.43, 0.48]);
      bar(0.31, 0.5, [0.24, 0.26, 0.3], [0.13, 0.14, 0.17]);
      bar(0.5, 0.64, [0.03, 0.035, 0.045], [0.02, 0.025, 0.03]);
      bar(0.64, 0.67, [0.85, 0.88, 0.93], [0.7, 0.74, 0.8]);
      bar(0.67, 0.84, [0.55, 0.59, 0.65], [0.22, 0.24, 0.28]);
      bar(0.84, 1, [0.08, 0.09, 0.1], [0.03, 0.035, 0.04]);
    } else {
      // Front face, catching a little light along its top edge.
      const faceSplit = front + faceH * 0.3;
      this._band(front, faceSplit, [52 / 255, 64 / 255, 84 / 255], 1, [20 / 255, 26 / 255, 37 / 255], 1);
      this._band(faceSplit, front + faceH, [20 / 255, 26 / 255, 37 / 255], 1, [6 / 255, 8 / 255, 12 / 255], 1);
    }
    // In star power the deck's back edge burns cyan, like the rails.
    const star = this._starAtStrike(songTime);
    const cyan = [120 / 255, 220 / 255, 1];
    const lip = [175 / 255, 200 / 255, 1].map((c, i) => c + (cyan[i] - c) * star);
    if (star > 0) {
      band(top - r * 0.5, top, cyan, 0, cyan, 0.45 * star, "add");
      band(top, top + r * 0.5, cyan, 0.45 * star, cyan, 0, "add");
    }
    const lipA = drums ? 0.6 * star : 0.42 + 0.5 * star;
    if (lipA > 0) band(top, top + Math.max(1, r * (0.035 + 0.03 * star)), lip, lipA, lip, lipA);
    if (!drums) this._band(front, front + 1, lip, 0.22, lip, 0.22);
    this._deck = { front, faceH };
  }

  // How far the drum bar's arch drops at screen x (0 on guitar).
  _archAt(x) {
    if (!this._archK) return 0;
    const u = (x - this.proj.centerX) / this._archHalf;
    return this._archK * u * u;
  }

  // The arch's slope at screen x, as an angle.
  _archAngle(x) {
    if (!this._archK) return 0;
    return Math.atan((2 * this._archK * (x - this.proj.centerX)) / (this._archHalf * this._archHalf));
  }

  // Like _band, but bent down along the drum bar's arch and reaching a little
  // past the rails.
  // `over` is how far it reaches past the rails. With `ends` ({ top, bottom })
  // it is a piece of the solid bar: as wide as the bar at the strike line,
  // its ends rounded off over the bar's full height.
  _archBand(y0, y1, c0, a0, c1, a1, blend = "normal", over = 0, ends = null) {
    if (!(y1 > y0)) return;
    const p = this.proj;
    const solid = p.halfWidthNear * p.scaleForY(p.strikeY) + over;
    const h0 = ends ? solid : p.halfWidthNear * p.scaleForY(y0) + over;
    const h1 = ends ? solid : p.halfWidthNear * p.scaleForY(y1) + over;
    const mix = (k) => [[0, 1, 2].map((i) => c0[i] + (c1[i] - c0[i]) * k), a0 + (a1 - a0) * k];
    // The vertical span left at screen x once the bar's end is rounded off.
    const span = (x) => {
      if (!ends) return [y0, y1];
      // A blunt end, rounded through its full height.
      const R = (ends.bottom - ends.top) * 0.48;
      const d = solid - Math.abs(x - p.centerX);
      if (d < 0) return [y0, y0];
      const cut = d >= R ? 0 : R - Math.sqrt(R * R - (R - d) * (R - d));
      return [Math.max(y0, ends.top + cut), Math.min(y1, ends.bottom - cut)];
    };
    const cmd = this._command("strip", blend);
    const N = ends ? 72 : 24;
    // Columns bunch up toward the ends, where the rounding is.
    const at = (j) => {
      const f = (j / N) * 2 - 1;
      return Math.sign(f) * (1 - Math.pow(1 - Math.abs(f), 1.6));
    };
    for (let j = 0; j < N; j++) {
      const fa = at(j);
      const fb = at(j + 1);
      const cols = [[p.centerX + fa * h0, p.centerX + fa * h1], [p.centerX + fb * h0, p.centerX + fb * h1]].map(([xt, xb]) => {
        let [s0, s1] = span((xt + xb) / 2);
        const ok = s1 > s0;
        // Past the rounding this band is gone: pinch it to a point.
        if (!ok) s0 = s1 = Math.min(y1, Math.max(y0, (s0 + s1) / 2));
        const k0 = (s0 - y0) / (y1 - y0);
        const k1 = (s1 - y0) / (y1 - y0);
        return { xt: xt + (xb - xt) * k0, xb: xt + (xb - xt) * k1, s0, s1, m0: mix(k0), m1: mix(k1), ok };
      });
      const [a, b2] = cols;
      if (!a.ok && !b2.ok) continue;
      const quad = [
        [a.xt, a.s0, a.m0], [b2.xt, b2.s0, b2.m0], [b2.xb, b2.s1, b2.m1],
        [a.xt, a.s0, a.m0], [b2.xb, b2.s1, b2.m1], [a.xb, a.s1, a.m1],
      ];
      for (const [x, y, [c, al]] of quad) this._vertex(x, y + this._archAt(x), c, al, 0, 1, 0, 0, 0, 0);
      cmd.count += 6;
    }
  }


  // A band across the board between two screen heights, its sides on the
  // board's edges, shaded from one color at the top to another at the bottom.
  _band(y0, y1, c0, a0, c1, a1, blend = "normal") {
    if (!(y1 > y0)) return;
    const p = this.proj;
    const h0 = p.halfWidthNear * p.scaleForY(y0);
    const h1 = p.halfWidthNear * p.scaleForY(y1);
    const cmd = this._command("strip", blend);
    const corners = [
      [p.centerX - h1, y1, c1, a1], [p.centerX + h1, y1, c1, a1], [p.centerX + h0, y0, c0, a0],
      [p.centerX - h1, y1, c1, a1], [p.centerX + h0, y0, c0, a0], [p.centerX - h0, y0, c0, a0],
    ];
    for (const [x, y, c, a] of corners) this._vertex(x, y, c, a, 0, 1, 0, 0, 0, 0);
    cmd.count += 6;
  }

  _drawStrikeZone(songTime) {
    const p = this.proj;
    const { scale, y } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const FLASH = 0.12;
    if (this.instrument === "drums") this._drawDrumBar(songTime, y, r, scale);
    const deck = this._deck;
    this._pistons.length = 0;
    if (this.playMode) this._drawOverstrum(songTime, y, r, scale);
    const laneW = (p.halfWidthNear * 2 * scale) / this.laneCount;
    for (let lane = 0; lane < this.laneCount; lane++) {
      const x = p.centerX + (p.laneCenterNear(lane) - p.centerX) * scale;
      const color = rgb(this.laneColors[lane]);
      const sustaining = this._sustainLanes.has(lane);
      const flashAt = this.hitFlash.get(lane);
      const since = flashAt !== undefined ? songTime - flashAt : -1;
      const flash = since >= 0 && since < FLASH ? 1 - since / FLASH : 0;
      // Play mode: a fret the player holds is lit and a little up, hit or not.
      const down = this.playMode && !!this._playHeld?.lanes[lane];
      const lit = sustaining || flash > 0 || down;
      const pulse = sustaining ? (this.reduceMotion ? 0.16 : 0.16 + 0.1 * Math.sin(songTime * 5 + lane * 1.3)) : 0;
      const glow = Math.max(flash, pulse, down ? 0.3 : 0);
      // The lane's light on the deck's front face: dim at rest, bright on a hit.
      if (deck && this.instrument !== "drums") {
        const ledH = Math.max(2, deck.faceH * 0.34);
        const ledW = laneW * 0.62;
        const ledY = deck.front + (deck.faceH - ledH) / 2;
        const on = lit ? Math.max(0.55, glow) : 0;
        this._shapeAt(x - ledW / 2, ledY, ledW, ledH, {
          radius: ledH / 2, grad: 1, c0: rgba(color, 0.35 + 0.5 * on), c1: rgba(shadeRgb(color, 0.35 * on), 0.55 + 0.45 * on), c2: rgba(color, 0.35 + 0.5 * on),
        });
        if (on > 0) {
          this._shapeAt(x - ledW, ledY - ledH * 2.5, ledW * 2, ledH * 6, {
            ellipse: true, grad: 2, c0: rgba(color, 0.5), c1: rgba(color, 0.15), c2: rgba(color, 0), alpha: on,
          }, "add");
        }
      }
      // Like a Guitar Hero fret, the top hops up on a hit and settles back in
      // its socket; it stays up while a sustain rings and drops when it ends.
      const held = this._fretHeld;
      if (sustaining) held[lane] = songTime;
      const released = songTime - held[lane];
      let lift = fretHop(since);
      if (sustaining) lift = Math.max(lift, 0.85);
      else if (released >= 0 && released < FRET_SETTLE) lift = Math.max(lift, 0.85 * fretHop(released));
      if (down) lift = Math.max(lift, PRESS_LIFT);
      if (this.reduceMotion) lift = 0;
      if (this.instrument === "drums") {
        // A tom hops its pad a little, a cymbal rocks it.
        const cymbal = !!this._cymbalHit[lane];
        const still = this.reduceMotion;
        const rock = still || !cymbal ? 0 : cymbalRock(since);
        const hop = still || cymbal ? 0 : Math.max(fretHop(since) * 0.7, down ? PRESS_LIFT * 0.5 : 0);
        const dy = this._archAt(x);
        const angle = this._archAngle(x);
        const base = this._buttonSprite(lane, "pad-base");
        const half = base.half;
        this._spriteAt(base, x - half, y + dy - half, half * 2, half * 2, 1, "normal", null, 0, angle);
        this._pistons.push({ pad: true, x, lane, color, lit, glow, lift: hop, half, y: y + dy, r, tilt: 1 + rock * 0.02, angle });
        continue;
      }
      const base = this._buttonSprite(lane, "base");
      const half = base.half;
      this._spriteAt(base, x - half, y - half, half * 2, half * 2);
      this._pistons.push({ x, lane, color, lit, glow, lift, half, y, r, tilt: 1, angle: 0 });
    }
  }

  // Play mode: a wrong strum or pad flashes the strike line red.
  _drawOverstrum(songTime, y, r, scale) {
    const e = songTime - this._overAt;
    if (!(e >= 0 && e < OVERSTRUM_LIFE)) return;
    const p = this.proj;
    const k = 1 - e / OVERSTRUM_LIFE;
    const half = p.halfWidthNear * scale * 1.04;
    const h = r * 1.5;
    const red = [1, 0.27, 0.32];
    this._shapeAt(p.centerX - half, y - h / 2, half * 2, h, {
      radius: h / 2, grad: 1, mid: 0.5, c0: rgba(red, 0), c1: rgba(red, 0.75), c2: rgba(red, 0), alpha: k * k,
    }, "add");
  }

  // How far a kick punch has dipped the whole view, in CSS pixels.
  _kickPunch() {
    if (this.reduceMotion || !(this._kickSince >= 0)) return 0;
    const p = this.proj;
    return p.gemRadiusNear * p.project(0).scale * 0.13 * this._kickPower * kickThump(this._kickSince);
  }

  // A strip across the board between two screen y's, `half` wide, bent by
  // `bend` of the drum bar's arch, fading out over its last `edge` toward
  // each end.
  _arcStrip(y0, y1, half, bend, c, a0, a1, blend = "add", edge = 0.2) {
    const p = this.proj;
    const cmd = this._command("strip", blend);
    const N = 28;
    for (let j = 0; j < N; j++) {
      const fa = (j / N) * 2 - 1;
      const fb = ((j + 1) / N) * 2 - 1;
      const xa = p.centerX + fa * half;
      const xb = p.centerX + fb * half;
      const ea = Math.min(1, (1 - Math.abs(fa)) / edge);
      const eb = Math.min(1, (1 - Math.abs(fb)) / edge);
      const ya = this._archAt(xa) * bend;
      const yb = this._archAt(xb) * bend;
      const v = [[xa, y0 + ya, a0 * ea], [xb, y0 + yb, a0 * eb], [xb, y1 + yb, a1 * eb],
        [xa, y0 + ya, a0 * ea], [xb, y1 + yb, a1 * eb], [xa, y1 + ya, a1 * ea]];
      for (const [x, y, a] of v) this._vertex(x, y, c, a, 0, 1, 0, 0, 0, 0);
      cmd.count += 6;
    }
  }

  // A kick throws a broad glow up the board from the bar, rising and
  // fading.
  _drawKickWave() {
    const e = this._kickSince;
    const LIFE = 0.26;
    if (e >= LIFE) return;
    const p = this.proj;
    const k = e / LIFE;
    const f = (1 - k) * (1 - k);
    const { scale, y } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const rise = this.reduceMotion ? 1.2 : 0.8 + 2.6 * (1 - (1 - k) * (1 - k) * (1 - k));
    const top = y - r * rise;
    const half = p.halfWidthNear * scale;
    const kc = rgb(KICK_COLOR);
    this._arcStrip(top, y, half, 0.5, kc, 0, 0.38 * f * this._kickPower, "add", 0.25);
  }

  // A kick lights the drum bar itself: its chrome lip flashes white-hot and
  // a glow spills off it, flaring out and fading.
  _drawKickFlash() {
    this._drawKickBurst();
    const e = this._kickSince;
    const f = kickFlash(e, 0.22) * 0.75 * this._kickPower;
    if (f <= 0) return;
    const p = this.proj;
    const { scale, y: sy } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const y = sy + r * 0.6;
    const half = p.halfWidthNear * scale * (1 + RAIL) + r * 0.6;
    const kc = rgb(KICK_COLOR);
    const white = shadeRgb(kc, 0.75);
    const spread = this.reduceMotion ? 0.4 : 0.3 + 0.7 * Math.min(1, e / 0.1);
    const h = r * (0.25 + 0.45 * spread);
    this._arcStrip(y - h, y, half, 1, kc, 0, f * 0.6, "add", 0.1);
    this._arcStrip(y, y + h * 1.4, half, 1, kc, f * 0.6, 0, "add", 0.1);
    const c = r * 0.07;
    this._arcStrip(y - c, y, half * 0.97, 1, white, 0, f, "add", 0.06);
    this._arcStrip(y, y + c * 1.5, half * 0.97, 1, white, f, 0, "add", 0.06);
  }

  // The kick note bursts as it lands: a plank of light across the pads that
  // flares taller and wider than the note and fades.
  _drawKickBurst() {
    const e = this._kickSince;
    const f = kickFlash(e, 0.2) * 0.65 * this._kickPower;
    if (f <= 0) return;
    const p = this.proj;
    const { scale, y } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const grow = this.reduceMotion ? 0.3 : 1 - Math.pow(1 - Math.min(1, e / 0.14), 3);
    const half = p.halfWidthNear * scale * (0.97 + 0.06 * grow);
    const h = r * (0.3 + 0.45 * grow);
    const kc = rgb(KICK_COLOR);
    const hot = shadeRgb(kc, 0.5);
    const white = shadeRgb(kc, 0.85);
    this._arcStrip(y - h, y, half, 1, kc, 0, f * 0.7, "add", 0.15);
    this._arcStrip(y, y + h * 0.8, half, 1, kc, f * 0.7, 0, "add", 0.15);
    const c = r * 0.33 * (1 - 0.6 * grow);
    this._arcStrip(y - c, y, half * 0.96, 1, hot, f * 0.3, f, "add", 0.1);
    this._arcStrip(y, y + c, half * 0.96, 1, white, f, f * 0.3, "add", 0.1);
  }

  // Sparks thrown up from along the bar on a kick.
  _spawnKickBurst(songTime) {
    const fx = this.effectProfile;
    if (this._particles.length > fx.particleCap) return;
    const p = this.proj;
    const { scale, y: strikeY } = p.project(0);
    const half = p.halfWidthNear * scale;
    const color = shadeRgb(rgb(KICK_COLOR), 0.25);
    const n = Math.max(3, Math.round(fx.particleCount * 1.5 * this._kickPower));
    for (let i = 0; i < n; i++) {
      const u = ((i + Math.random()) / n) * 2 - 1;
      const x = p.centerX + u * half * 0.95;
      const y = strikeY + this._archAt(x) + p.gemRadiusNear * scale * 0.3;
      const ang = -Math.PI / 2 + u * 0.7 + (Math.random() - 0.5) * 0.7;
      const spd = (fx.particleSpeed * 0.8 + Math.random() * fx.particleSpeedJitter) * scale;
      this._particles.push({
        x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, born: songTime,
        life: (fx.particleLife + Math.random() * fx.particleLifeJitter) * 0.8,
        r: (1.5 + Math.random() * 2) * scale, color,
      });
    }
  }

  // Drums: metal posts between the pads and the kick's orange caps at both
  // ends of the row, which flash with every kick.
  _drawDrumBar(songTime, y, r, scale) {
    const p = this.proj;
    const half = p.halfWidthNear * scale;
    const since = this._kickSince ?? -1;
    const kick = kickFlash(since, 0.22) * this._kickPower;
    const dy = 0;
    const kc = rgb(KICK_COLOR);
    // A pair of metal ribs between pads, tilted with the bar.
    const laneW = (half * 2) / this.laneCount;
    for (let k = 0; k <= this.laneCount; k++) {
      const x = p.centerX - half + laneW * k;
      const yy = y + dy + this._archAt(x);
      if (k === 0 || k === this.laneCount) continue;
      const ribs = this._buttonSprite(0, "ribs");
      const hs = ribs.half;
      this._spriteAt(ribs, x - hs, yy - hs, hs * 2, hs * 2, 1, "normal", null, 0, this._archAngle(x));
    }
    // The kick caps sit just outside the rails, where the rails end: each
    // leans with its rail, its top level with the pads, and rests on a round
    // grey knob that sits on the bar's end. Every kick lights the caps.
    const glow = kick * 0.55;
    const w = r * 0.66;
    for (const side of [-1, 1]) {
      const rail = (yy) => p.centerX + side * (p.halfWidthNear * p.scaleForY(yy) - r * 0.06);
      // A dull grey post under the cap's outer half, standing on the bar's
      // end on a small bracket.
      const kw = w * 0.72;
      const kx = rail(y + r * 0.4) + side * w * 0.52;
      const base = y + dy + this._archAt(kx);
      const ky0 = base + r * 0.05;
      const ky1 = base + r * 0.6;
      this._shapeAt(kx - kw / 2, ky0, kw, ky1 - ky0, {
        radius: kw * 0.18, grad: 1, mid: 0.4,
        c0: [0.1, 0.11, 0.13, 1], c1: [0.4, 0.42, 0.46, 1], c2: [0.08, 0.09, 0.1, 1],
      });
      this._shapeAt(kx - kw / 2, ky1 - r * 0.22, kw, r * 0.22, {
        radius: kw * 0.18, grad: 0, c0: [0, 0, 0, 0], c1: [0, 0, 0, 0.35], c2: [0, 0, 0, 0.35],
      });
      this._shapeAt(kx - kw * 0.66, ky1 - r * 0.07, kw * 1.32, r * 0.1, {
        radius: r * 0.04, grad: 0, c0: [0.82, 0.85, 0.9, 1], c1: [0.55, 0.58, 0.63, 1], c2: [0.3, 0.32, 0.36, 1],
      });
      // The cap, in columns from the rail outward.
      const cmd = this._command("strip", "normal");
      const N = 8;
      const light = shadeRgb(kc, 0.45 + glow);
      const face = shadeRgb(kc, 0.08 + glow);
      const low = shadeRgb(kc, -0.02 + glow);
      const lip = shadeRgb(kc, -0.42 + glow);
      const col = (f) => {
        const c = 2 * f - 1;
        const round = Math.sqrt(Math.max(0, 1 - c * c * c * c));
        const top = y - r * 0.64 + r * 0.08 * (1 - round);
        // A shallow curve along the bottom sits over the post.
        const bottom = y + r * 0.19 - r * 0.09 * Math.sin(Math.PI * f) - r * 0.04 * (1 - round);
        const pt = (yy) => {
          const x = rail(yy) + side * f * w;
          return [x, yy + dy + this._archAt(x)];
        };
        return [pt(top), pt(top + r * 0.13), pt(bottom - r * 0.09), pt(bottom)];
      };
      let prev = col(0);
      for (let j = 1; j <= N; j++) {
        const next = col(j / N);
        // Slightly rounded across: brightest a third of the way out.
        const shadeAt = (k) => (c) => shadeRgb(c, -0.45 * (k - 0.35) * (k - 0.35));
        const s0 = shadeAt((j - 1) / N);
        const s1 = shadeAt(j / N);
        for (const [i0, i1, ca, cb] of [[0, 1, light, light], [1, 2, face, low], [2, 3, lip, lip]]) {
          const quad = [
            [prev[i0], s0(ca)], [next[i0], s1(ca)], [next[i1], s1(cb)],
            [prev[i0], s0(ca)], [next[i1], s1(cb)], [prev[i1], s0(cb)],
          ];
          for (const [[x, yy], c] of quad) this._vertex(x, yy, c, 1, 0, 1, 0, 0, 0, 0);
          cmd.count += 6;
        }
        prev = next;
      }
      if (kick > 0) {
        const gx = rail(y) + side * w * 0.5;
        const gy = y + dy + this._archAt(gx) - r * 0.2;
        this._shapeAt(gx - r * 1.1, gy - r * 1.1, r * 2.2, r * 2.2, {
          ellipse: true, grad: 2, c0: rgba(shadeRgb(kc, 0.4), 0.7), c1: rgba(kc, 0.22), c2: rgba(kc, 0), alpha: kick,
        }, "add");
      }
    }
  }

  // A short piece of the drum bar between two screen x's, bent along its
  // arch, shaded from top to bottom.
  _archSpan(x0, x1, y0, y1, c0, a0, c1, a1, blend = "normal") {
    const cmd = this._command("strip", blend);
    const N = 4;
    for (let j = 0; j < N; j++) {
      const xa = x0 + ((x1 - x0) * j) / N;
      const xb = x0 + ((x1 - x0) * (j + 1)) / N;
      const da = this._archAt(xa);
      const db = this._archAt(xb);
      const quad = [
        [xa, y0 + da, c0, a0], [xb, y0 + db, c0, a0], [xb, y1 + db, c1, a1],
        [xa, y0 + da, c0, a0], [xb, y1 + db, c1, a1], [xa, y1 + da, c1, a1],
      ];
      for (const [x, yy, c, a] of quad) this._vertex(x, yy, c, a, 0, 1, 0, 0, 0, 0);
      cmd.count += 6;
    }
  }

  // The fret tops go in front of the fire, so they're seen hopping through it.
  _drawPistons() {
    for (const { pad, x, lane, color, lit, glow, lift, half, y, r, tilt, angle } of this._pistons) {
      const rise = r * 0.42 * lift;
      if (lit && rise > 0.5) {
        // Light from the lane spills out of the socket under the raised top.
        this._shapeAt(x - r * 0.95, y - r * 0.2, r * 1.9, r * 0.66, {
          ellipse: true, grad: 2, c0: rgba(shadeRgb(color, 0.5), 0.95), c1: rgba(color, 0.45), c2: rgba(color, 0), alpha: Math.min(1, lift * 1.4),
        }, "add");
      }
      const top = this._buttonSprite(lane, pad ? (lit ? "pad-top-lit" : "pad-top") : lit ? "top-lit" : "top");
      // A rocking pad tilts toward or away from the player: taller or flatter.
      const h = half * tilt;
      this._spriteAt(top, x - half, y - rise - h, half * 2, h * 2, 1, "normal", null, 0, angle);
      if (lit && glow > 0) {
        this._spriteAt(this._buttonSprite(lane, pad ? "pad-glow" : "glow"), x - half, y - rise - h, half * 2, h * 2, Math.min(1, glow), "normal", null, 0, angle);
      }
    }
  }

  // ------------------------------------------------------------ notes

  _collectVisibleNotes(songTime) {
    const p = this.proj;
    const visNotes = this._visNotes;
    const visDepths = this._visDepths;
    const sustainLanes = this._sustainLanes;
    sustainLanes.clear();
    let count = 0;
    // Play mode keeps a little more past the line: a missed gem drops from the line, behind its own time.
    const past = this.playMode ? PLAY_PAST_LINE : 0.15;
    const first = songTime - p.lookAhead * past - (this.maxSustainSeconds || 0);
    const last = songTime + p.lookAhead * 1.05;
    const start = lowerBound(this.notes, first, "time");
    const end = lowerBound(this.notes, last, "time");
    for (let i = start; i < end; i++) {
      const note = this.notes[i];
      if (this.playMode && note.play) {
        if (!playVisible(note, songTime, sustainLanes)) continue;
      } else {
        const hit = note.time < songTime - ON_LINE;
        const sustaining = note.sustain > 0 && note.endTime > songTime;
        if (hit && !sustaining) continue;
        if (hit && sustaining && !note.open) for (const l of note.frets) sustainLanes.add(l);
      }
      const d = p.depthForTime(note.time, songTime);
      const dTail = note.sustain > 0 ? p.depthForTime(note.endTime, songTime) : d;
      if (d > 1.05) continue;
      if (dTail < -past) continue;
      visNotes[count] = note;
      visDepths[count] = d;
      count++;
    }
    visNotes.length = count;
    visDepths.length = count;
    return count;
  }

  _drawSustain(note, dHead, songTime) {
    if (!(note.sustain > 0 && note.endTime > note.time)) return;
    if (note.endTime <= songTime || dHead >= 1) return;
    const p = this.proj;
    // Play mode: a hit, held tail burns from the strike line; a dropped or
    // missed one dims; one not hit yet stays plain.
    const look = this.playMode && note.play ? tailLook(note) : -1;
    if (look === TAIL_NONE) return;
    const held = look >= 0 ? (look === TAIL_BURN ? 1 : 0) : note.time <= songTime ? 1 : 0;
    const dim = look === TAIL_DIM;
    const d0 = look === TAIL_BURN ? 0 : Math.max(0, dHead);
    const d1 = Math.min(1, p.depthForTime(note.endTime, songTime));
    if (d1 <= d0) return;
    const head = p.project(d0);
    const tail = p.project(d1);
    const fade = (1 - smoothstep(0.78, 0.98, d0)) * (dim ? MISS_ALPHA * 0.7 : 1);
    const phase = (songTime - note.time) * 7;
    if (note.open) {
      const c = rgb(dim ? MISS_COLOR : OPEN_NOTE_COLOR);
      const hh = p.halfWidthNear * head.scale;
      const ht = p.halfWidthNear * tail.scale;
      this._quad([
        [p.centerX - hh, head.y, -1, head.scale], [p.centerX + hh, head.y, 1, head.scale],
        [p.centerX + ht, tail.y, 1, tail.scale], [p.centerX - ht, tail.y, -1, tail.scale],
      ], c, [fade, fade, fade, fade], 2, held, phase, d1);
      if (held) this._shapeAt(p.centerX - hh, head.y - 3, hh * 2, 3, { c0: rgba(shadeRgb(c, 0.6), 1) });
      return;
    }
    const GLOW = 1.8;
    for (const lane of note.frets) {
      const nearX = p.laneCenterNear(lane) - p.centerX;
      const xh = p.centerX + nearX * head.scale;
      const xt = p.centerX + nearX * tail.scale;
      const wh = p.gemRadiusNear * 0.25 * head.scale * GLOW;
      const wt = p.gemRadiusNear * 0.25 * tail.scale * GLOW;
      const c = rgb(dim ? MISS_COLOR : this.laneColors[lane]);
      this._quad([
        [xh - wh, head.y, -1, head.scale], [xh + wh, head.y, 1, head.scale],
        [xt + wt, tail.y, 1, tail.scale], [xt - wt, tail.y, -1, tail.scale],
      ], c, [fade, fade, fade, fade], 1, held, phase, d1);
    }
  }

  _drawHead(note, d, songTime) {
    const play = this.playMode && note.play;
    if (!play && note.time < songTime - ON_LINE) return;
    const fade = (1 - smoothstep(0.78, 0.98, d)) * this._ghostAlpha;
    if (fade <= 0) return;
    const p = this.proj;
    if (this.instrument === "drums") {
      if (note.kick) {
        const look = play ? padLook(note, "kick") : 1;
        if (look !== GEM_HIDDEN) {
          const dk = play ? judgedDepth(padState(note, "kick"), d, songTime, p) : d;
          if (isDrumMarked(this._drumMarks, note, "kick")) this._markKickBar(dk, fade);
          this._drawKickBar(dk, note, look === GEM_MISSED ? fade * MISS_ALPHA * missFade(dk) : fade);
        }
      }
      for (const lane of note.frets) {
        const look = play ? padLook(note, lane) : 1;
        if (look === GEM_HIDDEN) continue;
        const dl = play ? judgedDepth(padState(note, lane), d, songTime, p) : d;
        const { x, y, scale } = p.place(lane, dl);
        if (scale <= 0) continue;
        if (isDrumMarked(this._drumMarks, note, lane)) {
          const settleMark = 1 - smoothstep(0, 0.15, dl);
          const rr = p.gemRadiusNear * scale;
          this._markRing(x - rr * 1.36, y + this._archAt(x) * settleMark - rr * 1.28, rr * 2.72, rr * 2.56, { ellipse: true }, fade, rr);
        }
        const kind = note.cymbals?.includes(lane) ? "cymbal" : "tom";
        const settle = 1 - smoothstep(0, 0.15, dl);
        const missed = look === GEM_MISSED;
        this._drawGem(x, y + this._archAt(x) * settle, p.gemRadiusNear * scale, missed ? MISS_COLOR : this.laneColors[lane], kind, missed ? false : note.star, songTime, missed ? fade * MISS_ALPHA * missFade(dl) : fade);
      }
      return;
    }
    const look = play ? chordLook(note) : 1;
    if (look === GEM_HIDDEN) return;
    if (play) d = judgedDepth(play, d, songTime, p);
    const missed = look === GEM_MISSED;
    const alpha = missed ? fade * MISS_ALPHA * missFade(d) : fade;
    if (note.open) {
      const { scale, y } = p.project(d);
      if (scale <= 0) return;
      const half = p.halfWidthNear * scale;
      const h = Math.max(3, 14 * scale);
      const x = p.centerX - half;
      const top = y - h / 2;
      if (isDrumMarked(this._drumMarks, note, "open")) this._markKickBar(d, alpha);
      this._shapeAt(x, top + Math.max(1, h * 0.1), half * 2, h, { radius: h / 2, c0: [0, 0, 0, 0.55], alpha });
      const oc = rgb(missed ? MISS_COLOR : OPEN_NOTE_COLOR);
      const star = note.star && !missed;
      const grad = star
        ? { c0: [250 / 255, 253 / 255, 1, 0.98], c1: [205 / 255, 228 / 255, 1, 0.92], c2: [140 / 255, 170 / 255, 235 / 255, 0.85] }
        : { c0: rgba(shadeRgb(oc, 0.42), 0.96), c1: rgba(shadeRgb(oc, 0.05), 0.9), c2: rgba(shadeRgb(oc, -0.28), 0.85) };
      this._shapeAt(x, top, half * 2, h, { radius: h / 2, mid: 0.45, alpha, ...grad });
      this._shapeAt(x + h / 2, top, half * 2 - h, Math.max(1, h * 0.2), {
        c0: star ? [1, 1, 1, 0.85] : [244 / 255, 224 / 255, 1, 0.6], alpha,
      });
      return;
    }
    for (const lane of note.frets) {
      const { x, y, scale } = p.place(lane, d);
      if (scale <= 0) continue;
      if (isDrumMarked(this._drumMarks, note, lane)) {
        const rr = p.gemRadiusNear * scale;
        this._markRing(x - rr * 1.36, y - rr * 1.28, rr * 2.72, rr * 2.56, { ellipse: true }, alpha, rr);
      }
      this._drawGem(x, y, p.gemRadiusNear * scale, missed ? MISS_COLOR : this.laneColors[lane], note.kind || "strum", missed ? false : note.star, songTime, alpha);
    }
  }

  _drawGem(x, y, r, color, kind, star, songTime, alpha) {
    if (!(r > 0)) return;
    const drum = kind === "tom" || kind === "cymbal";
    if (star && !drum) {
      const angle = this.reduceMotion ? 0 : (((songTime * Math.PI) / 8) % STAR_PERIOD + STAR_PERIOD) % STAR_PERIOD;
      const pos = (angle / STAR_PERIOD) * STAR_FRAMES;
      const f0 = Math.floor(pos) % STAR_FRAMES;
      const f1 = (f0 + 1) % STAR_FRAMES;
      const a = this._gemSprite(color, kind, true, f0);
      const b = this._gemSprite(color, kind, true, f1);
      this._spriteAt(a, x - r * 2, y - r * 2, r * 4, r * 4, alpha, "normal", b, pos - Math.floor(pos));
      return;
    }
    this._spriteAt(this._gemSprite(color, kind, !!star, 0), x - r * 2, y - r * 2, r * 4, r * 4, alpha);
  }

  // A kick note: a long flat plank across the pads, its top lit, a bright
  // bevel, then a front face in shadow, with silver end blocks like a tom's.
  // Near the strike line it bends with the drum bar. A double kick has a
  // dark seam along its top.
  // The ring behind a picked kick bar.
  _markKickBar(d, fade) {
    const p = this.proj;
    const { scale, y } = p.project(d);
    if (scale <= 0) return;
    const r = p.gemRadiusNear * scale;
    const half = p.halfWidthNear * scale * 0.97;
    const h = Math.max(4, r * 0.66);
    const pad = Math.max(2, h * 0.35);
    const settle = 1 - smoothstep(0, 0.15, d);
    this._markRing(p.centerX - half - pad, y + this._archAt(p.centerX) * settle - h / 2 - pad, half * 2 + pad * 2, h + pad * 2, { radius: (h + pad * 2) / 2 }, fade, h * 2);
  }

  // A picked hit's ring: a lavender line just inside the shape's edge, with a
  // soft glow of two wider, fainter rings around it (as the vocals stage rings
  // its picked note).
  _markRing(x, y, w, h, shape, fade, size) {
    const t = Math.max(2, size * 0.13);
    for (const [grow, band, alpha] of [[t * 2, t * 1.3, 0.12], [t, t, 0.3], [0, t, 1]]) {
      this._shapeAt(x - grow, y - grow, w + grow * 2, h + grow * 2, {
        ellipse: shape.ellipse,
        radius: shape.radius ? shape.radius + grow : 0,
        ring: band,
        c0: DRUM_MARK_RGBA(1),
        alpha: fade * alpha,
      });
    }
  }

  _drawKickBar(d, note, fade) {
    const p = this.proj;
    const { scale, y } = p.project(d);
    if (scale <= 0) return;
    const r = p.gemRadiusNear * scale;
    const half = p.halfWidthNear * scale * 0.97;
    const h = Math.max(4, r * 0.66);
    const settle = 1 - smoothstep(0, 0.15, d);
    const x0 = p.centerX - half;
    const w = half * 2;
    const endW = Math.min(r * 0.5, w * 0.1);
    const seam = Math.max(0.75, r * 0.045);
    const kc = note.star ? [0.92, 0.95, 1] : rgb(KICK_COLOR);
    const metal = note.star ? rgb(KICK_COLOR) : [0.8, 0.84, 0.88];
    // Rows down the plank, as [top, bottom, color at top, color at bottom].
    const rows = (c, lift) => [
      [-0.5, -0.4, shadeRgb(c, 0.62 * lift), shadeRgb(c, 0.5 * lift)],
      [-0.4, 0.02, shadeRgb(c, 0.34 * lift), shadeRgb(c, 0.04)],
      [0.02, 0.11, shadeRgb(c, 0.72 * lift), shadeRgb(c, 0.3 * lift)],
      [0.11, 0.5, shadeRgb(c, -0.28), shadeRgb(c, -0.64)],
    ];
    const body = rows(kc, 1);
    const ends = rows(metal, 1);
    const dark = rows(shadeRgb(kc, -0.55), 0.3);
    // Column edges: fine at the rounded ends, coarse along the middle.
    const xs = [];
    for (let k = 0; k <= 4; k++) xs.push(x0 + (endW * k) / 4);
    xs.push(x0 + endW + seam);
    for (let k = 1; k < 16; k++) xs.push(x0 + endW + seam + ((w - 2 * (endW + seam)) * k) / 16);
    xs.push(x0 + w - endW - seam);
    for (let k = 0; k <= 4; k++) xs.push(x0 + w - endW + (endW * k) / 4);
    const R = h * 0.22;
    // How far the ends' corners are rounded off, at screen x.
    const pinch = (x) => {
      const e = Math.min(x - x0, x0 + w - x);
      return e >= R ? 0 : R - Math.sqrt(Math.max(0, R * R - (R - e) * (R - e)));
    };
    const yAt = (x, off) => {
      const k = pinch(x);
      const t = off === -0.5 ? k : off === 0.5 ? -k : 0;
      return y + off * h + t + this._archAt(x) * settle;
    };
    const cmd = this._command("strip", "normal");
    const quad = (xa, xb, ya0, ya1, yb0, yb1, c0, c1, a0, a1) => {
      const v = [[xa, ya0, c0, a0], [xb, yb0, c0, a0], [xb, yb1, c1, a1], [xa, ya0, c0, a0], [xb, yb1, c1, a1], [xa, ya1, c1, a1]];
      for (const [vx, vy, c, al] of v) this._vertex(vx, vy, c, al * fade, 0, 1, 0, 0, 0, 0);
      cmd.count += 6;
    };
    // A soft shadow on the board under it.
    for (let j = 0; j < xs.length - 1; j++) {
      const xa = xs[j];
      const xb = xs[j + 1];
      const ya = yAt(xa, 0.5) - h * 0.05;
      const yb = yAt(xb, 0.5) - h * 0.05;
      quad(xa, xb, ya, ya + h * 0.45, yb, yb + h * 0.45, [0, 0, 0], [0, 0, 0], 0.5, 0);
    }
    for (let j = 0; j < xs.length - 1; j++) {
      const xa = xs[j];
      const xb = xs[j + 1];
      const mid = (xa + xb) / 2;
      const isEnd = mid < x0 + endW || mid > x0 + w - endW;
      const isSeam = !isEnd && (mid < x0 + endW + seam || mid > x0 + w - endW - seam);
      const set = isEnd ? ends : isSeam ? dark : body;
      for (const [t, b, c0, c1] of set) {
        quad(xa, xb, yAt(xa, t), yAt(xa, b), yAt(xb, t), yAt(xb, b), c0, c1, 1, 1);
      }
      if (note.doubleKick && !isEnd && !isSeam) {
        const c = shadeRgb(kc, -0.5);
        quad(xa, xb, yAt(xa, -0.22), yAt(xa, -0.14), yAt(xb, -0.22), yAt(xb, -0.14), c, c, 0.85, 0.85);
      }
    }
  }

  // ------------------------------------------------------------ effects

  _spawnHitBurst(lane, songTime) {
    const fx = this.effectProfile;
    if (this._particles.length > fx.particleCap) return;
    const p = this.proj;
    const { scale, y: strikeY } = p.project(0);
    // Sparks fly off the top of the piston as it pops up.
    const x = p.centerX + (p.laneCenterNear(lane) - p.centerX) * scale;
    const y = strikeY + this._archAt(x) - p.gemRadiusNear * scale * (this.reduceMotion ? 0.1 : 0.9);
    const color = rgb(this.laneColors[lane] || "#ffffff");
    for (let i = 0; i < fx.particleCount; i++) {
      const ang = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.9;
      const spd = (fx.particleSpeed + Math.random() * fx.particleSpeedJitter) * scale;
      this._particles.push({
        x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, born: songTime,
        life: fx.particleLife + Math.random() * fx.particleLifeJitter,
        r: (2 + Math.random() * 2.5) * scale, color,
      });
    }
  }

  _drawParticles(songTime) {
    if (!this._particles.length) return;
    const g = 700;
    const alive = [];
    for (const pt of this._particles) {
      const e = songTime - pt.born;
      if (e < 0 || e > pt.life) continue;
      const x = pt.x + pt.vx * e;
      const y = pt.y + pt.vy * e + 0.5 * g * e * e;
      const a = 1 - e / pt.life;
      const r = pt.r * (0.5 + a * 0.5);
      this._shapeAt(x - r, y - r, r * 2, r * 2, { ellipse: true, c0: rgba(pt.color, 1), alpha: a });
      alive.push(pt);
    }
    this._particles = alive;
  }

  _spawnFlame(lane, songTime) {
    const fx = this.effectProfile;
    if (this._flames.length >= fx.flameCap) this._flames.shift();
    this._flames.push({ lane, born: songTime, life: fx.flameLife * 1.5, seed: Math.random() * 100, lean: (Math.random() - 0.5) * 0.3 });
  }

  // One column of fire, its root at (x, baseY).
  _flameAt(x, baseY, w, h, color, strength, age, seed, held, lean) {
    const cmd = this._command("flame", "add");
    const i = this._flameBatch.next();
    const d = this._flameBatch.data;
    d[i] = x - w / 2; d[i + 1] = baseY - h; d[i + 2] = w; d[i + 3] = h;
    d[i + 4] = color[0]; d[i + 5] = color[1]; d[i + 6] = color[2]; d[i + 7] = strength;
    d[i + 8] = age; d[i + 9] = seed; d[i + 10] = held; d[i + 11] = lean;
    cmd.count++;
  }

  // Each hit sends up a burst of fire with a ring of light washing out across
  // the deck; a ringing sustain keeps a lower flame going on its fret.
  _drawFlames(songTime) {
    const p = this.proj;
    const fx = this.effectProfile;
    const { scale, y: strikeY } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const baseY = strikeY - r * 0.12;
    const alive = [];
    for (const f of this._flames) {
      const e = songTime - f.born;
      if (e < 0 || e > f.life) continue;
      alive.push(f);
      const age = e / f.life;
      const x = p.centerX + (p.laneCenterNear(f.lane) - p.centerX) * scale;
      const color = rgb(this.laneColors[f.lane] || "#ffffff");
      // The ring: a thin band of the lane's color spreading out flat.
      const ring = r * (1.05 + 0.85 * Math.sqrt(age));
      const arch = this._archAt(x);
      this._shapeAt(x - ring, strikeY + arch - ring * 0.4, ring * 2, ring * 0.8, {
        ellipse: true, grad: 2, c0: rgba(color, 0), c1: rgba(shadeRgb(color, 0.3), 0.6), c2: rgba(color, 0), mid: 0.86, alpha: (1 - age) * (1 - age),
      }, "add");
      // A warm glow under the fire.
      const bg = r * fx.flameGlow;
      this._shapeAt(x - bg, baseY + arch - bg * 0.8, bg * 2, bg * 1.6, {
        ellipse: true, grad: 2, c0: rgba(shadeRgb(color, 0.5), 0.3), c1: rgba(color, 0.1), c2: [0, 0, 0, 0], mid: 0.45, alpha: 1 - age,
      }, "add");
      const attack = smoothstep(0, 0.12, age);
      const h = r * fx.flameHeight * (0.42 + 0.3 * attack + 0.12 * age);
      const w = r * 2.6;
      this._flameAt(x, baseY + arch, w, h, color, 1, age, f.seed, 0, f.lean);
    }
    this._flames = alive;
    if (!this.hitEffects || this.reduceMotion) return;
    for (const lane of this._sustainLanes) {
      const x = p.centerX + (p.laneCenterNear(lane) - p.centerX) * scale;
      const color = rgb(this.laneColors[lane] || "#ffffff");
      this._flameAt(x, baseY - r * 0.25, r * 1.8, r * fx.flameHeight * 0.42, color, 0.85, 0.3, lane * 17.3, 1, 0);
    }
  }
}
