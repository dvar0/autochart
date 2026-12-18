// The video frame compositor. The same class draws the sheet's live preview
// (on the page) and every exported frame (in the export worker): background
// cover or video, the vocals lane, the highway row, and the song-info credit.
// It draws from a serialized scene at a song time; nothing here reads a wall
// clock or the DOM.

import { HighwayRendererGL } from "../highway/HighwayRendererGL.js";
import { HighwayRenderer } from "../highway/HighwayRenderer.js";
import { VocalsRenderer } from "../highway/VocalsRenderer.js";
import { computeBeatGrid } from "../highway/beatGrid.js";
import { annotateNotes, markFillNotes, markStarNotes, resolveStarPhrases } from "../highway/noteFlags.js";
import { createCanvas } from "../highway/canvasCreate.js";
import { rearmVisualNotes, advanceVisualNotes } from "../highway/GameEngine.js";
import { VideoBackgroundSource, VideoElementBackgroundSource } from "./backgroundVideo.js";
import { VIDEO_FRAME, VIDEO_LAYOUT, highwaySlots, reviveScene, videoHighwaysTop } from "./serialization.js";

const VOCAL_LANE_ID = "vocals";
const TITLE_FONT = `700 ${VIDEO_LAYOUT.titleSize}px "Inter", system-ui, sans-serif`;
const ARTIST_FONT = `500 ${VIDEO_LAYOUT.artistSize}px "Inter", system-ui, sans-serif`;
// The video frame is darkened gently so the highways read over it (a tint,
// not a dimming filter).
const VIDEO_TINT = "rgba(8, 10, 18, 0.28)";
// The blurred cover backdrop, matched to the reference compositor: a small
// copy blurred wide, dimmed and almost desaturated, scaled up smooth, with a
// cool dark base so a warm cover never turns into a brown wash.
const COVER_FILTER = (blurPx) => `blur(${blurPx}px) brightness(0.4) saturate(0.18)`;
const COVER_TINT = "rgba(14, 18, 30, 0.5)";

function seededRandom(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneRenderableNotes(track, starPhrases) {
  const notes = (track?.notes || []).map((note, index) => ({
    ...note,
    index,
    frets: Array.isArray(note.frets) ? [...note.frets] : [],
    judged: false,
    result: null,
    ghosted: false,
    sustainDropped: false,
    sustainDropStartedAt: null,
    sustainHoldGraceUntil: 0,
    visualHeld: false,
  }));
  if (track?.instrument !== "drums") annotateNotes(notes, track?.song?.resolution || 192);
  else markFillNotes(notes, track?.fills || []);
  markStarNotes(notes, starPhrases || []);
  return notes;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, w, h, radius);
  else {
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }
}

// Draws `text`, trimming with an ellipsis when wider than maxWidth.
function fitText(ctx, text, maxWidth) {
  const value = String(text || "");
  if (!value || ctx.measureText(value).width <= maxWidth) return value;
  let lo = 0;
  let hi = value.length;
  const ellipsis = "…";
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = `${value.slice(0, mid).trimEnd()}${ellipsis}`;
    if (ctx.measureText(candidate).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${value.slice(0, lo).trimEnd()}${ellipsis}` : ellipsis;
}

function coverFitRect(srcW, srcH, dstW, dstH) {
  const sw = Math.max(1, srcW);
  const sh = Math.max(1, srcH);
  const scale = Math.max(dstW / sw, dstH / sh);
  const w = sw * scale;
  const h = sh * scale;
  return { x: (dstW - w) / 2, y: (dstH - h) / 2, w, h };
}

export class VideoCompositor {
  constructor({ width, height, canvas = null, scene, assets = {} }) {
    this.width = Math.max(2, Math.round(width));
    this.height = Math.max(2, Math.round(height));
    this.sx = this.width / VIDEO_FRAME.width;
    this.sy = this.height / VIDEO_FRAME.height;
    this.canvas = canvas || createCanvas(this.width, this.height);
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.ctx = this.canvas.getContext("2d", { alpha: false });
    this.scene = reviveScene(scene);
    this.assets = assets || {};
    this.coverBytes = assets.cover || null;
    this.backgroundBytes = assets.backgroundVideo || null;
    this.coverBitmap = assets.coverBitmap || null;
    this.ownsCoverBitmap = !assets.coverBitmap && Boolean(assets.cover);
    this.backgroundCanvas = null;
    this.backgroundVideo = null;
    this.backgroundActive = false;
    this.lanes = [];
    this._lastDrawn = null;
    this._clockMs = 0;
    this._prepared = false;
    this._preparing = null;
  }

  async prepare() {
    if (this._prepared) return this;
    if (!this._preparing) {
      this._preparing = (async () => {
        if (!this.coverBitmap && this.coverBytes) {
          try {
            const bytes = this.coverBytes instanceof Uint8Array ? this.coverBytes : new Uint8Array(this.coverBytes);
            this.coverBitmap = await createImageBitmap(new Blob([bytes]));
          } catch {
            this.coverBitmap = null;
          }
        }
        if (this.scene.bgVideoOn) {
          if (this.assets.backgroundUrl && typeof document !== "undefined" && typeof HTMLVideoElement !== "undefined") {
            this.backgroundVideo = new VideoElementBackgroundSource(this.assets.backgroundUrl);
            this.backgroundActive = await this.backgroundVideo.prepare();
          } else if (this.backgroundBytes) {
            this.backgroundVideo = new VideoBackgroundSource(this.backgroundBytes, this.width, this.height);
            this.backgroundActive = await this.backgroundVideo.prepare();
          }
        }
        this._buildCoverBackground();
        this._buildLanes();
        this._prepared = true;
      })();
    }
    await this._preparing;
    return this;
  }

  _buildCoverBackground() {
    const canvas = createCanvas(this.width, this.height);
    const ctx = canvas.getContext("2d");
    if (!this.coverBitmap) {
      ctx.fillStyle = "#0b0f1a";
      ctx.fillRect(0, 0, this.width, this.height);
      this.backgroundCanvas = canvas;
      return;
    }
    // Draw the cover small first; blurring and scaling the small copy up is
    // both cheap and smooth, and cached for the compositor's size.
    const smallW = Math.max(1, Math.round(this.width / 8));
    const smallH = Math.max(1, Math.round(this.height / 8));
    const small = createCanvas(smallW, smallH);
    const sctx = small.getContext("2d");
    const rect = coverFitRect(this.coverBitmap.width, this.coverBitmap.height, smallW, smallH);
    sctx.drawImage(this.coverBitmap, rect.x, rect.y, rect.w, rect.h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const blur = Math.max(4, 28 * (this.width / 1280));
    try {
      ctx.filter = COVER_FILTER(Math.round(blur * 10) / 10);
    } catch {
      // An older canvas without filters still gets the darkened, desaturated copy.
    }
    ctx.drawImage(small, 0, 0, this.width, this.height);
    ctx.filter = "none";
    ctx.fillStyle = COVER_TINT;
    ctx.fillRect(0, 0, this.width, this.height);
    this.backgroundCanvas = canvas;
  }

  _buildLanes() {
    for (const lane of this.lanes) this._disposeLane(lane);
    this.lanes = [];
    const vocalLanes = this.scene.lanes.filter((lane) => lane.kind === "vocals" || lane.id === VOCAL_LANE_ID);
    const highwayLanes = this.scene.lanes.filter((lane) => lane.kind !== "vocals" && lane.id !== VOCAL_LANE_ID).slice(0, 3);
    const scale = this.sx;
    let laneIndex = 0;
    for (const lane of vocalLanes.slice(0, 1)) {
      const rect = { x: 0, y: 0, w: VIDEO_FRAME.width, h: VIDEO_LAYOUT.vocalHeight };
      const canvas = createCanvas(Math.round(rect.w * scale), Math.round(rect.h * scale));
      const renderer = new VocalsRenderer(canvas, {
        band: true,
        fixedSize: { width: rect.w, height: rect.h, dpr: scale },
      });
      renderer.setInstrument("vocals");
      renderer.setVocals(lane.track.vocals);
      renderer.setNotes([]);
      renderer.setBeatTimes(lane.track.vocals?.beats?.times || [], lane.track.vocals?.beats?.strengths || null);
      renderer.resize();
      this.lanes.push({
        kind: "vocals",
        id: lane.id,
        key: lane.key,
        canvas,
        renderer,
        rect,
        seed: 7919 * (laneIndex + 3),
        rng: seededRandom(7919 * (laneIndex + 3)),
      });
      laneIndex += 1;
    }

    const slots = highwaySlots(highwayLanes.length, VIDEO_FRAME.width);
    // Song info off: the highways take the credit band's room too, so they
    // start right under the vocals (or the top of the frame without vocals).
    const top = videoHighwaysTop({
      hasVocals: vocalLanes.length > 0,
      songInfo: Boolean(this.scene.songInfo?.show),
    });
    const laneHeight = VIDEO_FRAME.height - top;
    // A single highway gets a bigger centred board; with no vocals it spans
    // the full frame.
    const soloHighway = highwayLanes.length === 1 && vocalLanes.length === 0;
    const singleHighway = highwayLanes.length === 1;
    highwayLanes.forEach((lane, index) => {
      const slot = slots[index] || { x: 0, width: VIDEO_FRAME.width };
      const rect = soloHighway
        ? { x: 0, y: top, w: VIDEO_FRAME.width, h: laneHeight }
        : { x: slot.x, y: top, w: slot.width, h: laneHeight };
      const canvas = createCanvas(Math.round(rect.w * scale), Math.round(rect.h * scale));
      const seed = 7919 * (laneIndex + 5);
      const laneState = {
        kind: "highway",
        id: lane.id,
        key: lane.key,
        canvas,
        renderer: null,
        rect,
        seed,
        rng: seededRandom(seed),
        renderNotes: [],
        noteCursor: 0,
        lastChartTime: null,
      };
      const options = {
        zMax: 1.75,
        effectProfile: "rich",
        fixedSize: { width: rect.w, height: rect.h, dpr: scale },
        now: () => this._clockMs,
        random: () => laneState.rng(),
        ...(singleHighway ? { maxAspect: 2.0, maxDesignWidth: 1100 } : {}),
      };
      try {
        laneState.renderer = new HighwayRendererGL(canvas, options);
      } catch {
        laneState.renderer = new HighwayRenderer(canvas, options);
      }
      const renderer = laneState.renderer;
      const track = lane.track;
      renderer.setInstrument(track.instrument === "drums" ? "drums" : "guitar");
      if (typeof renderer.setKickDip === "function") renderer.setKickDip(false);
      renderer.setReduceMotion(false);
      const starPhrases = resolveStarPhrases(track.starPower, track.tempoMap);
      const notes = cloneRenderableNotes(track, starPhrases);
      const lastTime = notes.length ? notes[notes.length - 1].endTime : 0;
      const grid = computeBeatGrid(track.tempoMap, track.song?.resolution || 192, lastTime);
      renderer.setNotes(notes);
      renderer.setBeatTimes(grid.times, grid.strengths);
      renderer.setStarPhrases(starPhrases);
      renderer.setSoloPhrases(track.solos || []);
      if (track.instrument === "drums") {
        renderer.setDrumRolls(track.rolls || null);
        renderer.setDrumFills(track.fills || null);
      }
      renderer.resize();
      laneState.renderNotes = notes;
      this.lanes.push(laneState);
      laneIndex += 1;
    });
  }

  _disposeLane(lane) {
    try {
      lane.renderer?.dispose?.();
    } catch {
      // ignore a renderer already closed
    }
  }

  // Song info and range only change the overlay, not the lanes or background:
  // update them without rebuilding any renderer.
  setOverlay({ range, songInfo } = {}) {
    if (range) {
      this.scene.range = { start: Number(range.start) || 0, end: Number(range.end) || 0 };
    }
    if (songInfo) {
      const show = Boolean(songInfo.show);
      // Toggling song info changes where the highways start (they grow into
      // the freed band when it is off), so the lanes are rebuilt for it.
      const relayout = this._prepared && Boolean(this.scene.songInfo?.show) !== show;
      this.scene.songInfo = {
        show,
        title: String(songInfo.title || ""),
        artist: String(songInfo.artist || ""),
        waveform: Array.from(songInfo.waveform || [], (value) => Number(value) || 0),
      };
      if (relayout) {
        this._buildLanes();
        this._lastDrawn = null;
      }
    }
  }

  _resetHighwayLane(lane, time) {
    lane.rng = seededRandom(lane.seed);
    lane.renderer.clearEffects?.();
    lane.noteCursor = rearmVisualNotes(lane.renderNotes, time, lane.renderer);
    lane.lastChartTime = time;
  }

  _advanceHighwayLane(lane, time) {
    lane.noteCursor = advanceVisualNotes(lane.renderNotes, lane.noteCursor, time, lane.renderer);
    lane.lastChartTime = time;
  }

  _drawVocalsMask(lane) {
    const ctx = lane.renderer.ctx;
    if (!ctx) return;
    const w = lane.canvas.width;
    const h = lane.canvas.height;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "destination-in";
    const gradient = ctx.createLinearGradient(0, 0, 0, h);
    gradient.addColorStop(0, "rgba(0,0,0,1)");
    gradient.addColorStop(0.74, "rgba(0,0,0,1)");
    gradient.addColorStop(0.9, "rgba(0,0,0,0.45)");
    gradient.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  _drawSongInfo(ctx, songTime) {
    const info = this.scene.songInfo;
    if (!info?.show) return;
    ctx.save();
    ctx.setTransform(this.sx, 0, 0, this.sy, 0, 0);
    const left = VIDEO_LAYOUT.creditLeft;
    const top = VIDEO_LAYOUT.creditTop;
    const size = VIDEO_LAYOUT.coverSize;
    if (this.coverBitmap) {
      ctx.save();
      drawRoundedRect(ctx, left, top, size, size, VIDEO_LAYOUT.coverRadius);
      ctx.clip();
      const rect = coverFitRect(this.coverBitmap.width, this.coverBitmap.height, size, size);
      ctx.drawImage(this.coverBitmap, left + rect.x, top + rect.y, rect.w, rect.h);
      ctx.restore();
      ctx.save();
      drawRoundedRect(ctx, left, top, size, size, VIDEO_LAYOUT.coverRadius);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      ctx.lineWidth = Math.max(1, size * 0.02);
      ctx.stroke();
      ctx.restore();
    } else {
      ctx.fillStyle = "rgba(255,255,255,0.1)";
      drawRoundedRect(ctx, left, top, size, size, VIDEO_LAYOUT.coverRadius);
      ctx.fill();
    }
    const textX = left + size + VIDEO_LAYOUT.creditGap;
    const maxText = VIDEO_FRAME.width - textX - VIDEO_LAYOUT.creditRight;
    const title = String(info.title || "");
    const artist = String(info.artist || "");
    const titleTop = top + VIDEO_LAYOUT.creditTitleTop;
    const artistTop = titleTop + VIDEO_LAYOUT.titleSize + VIDEO_LAYOUT.creditArtistGap;
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillStyle = "#ffffff";
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = Math.round(VIDEO_LAYOUT.titleSize * 0.5);
    if (title) {
      ctx.font = TITLE_FONT;
      ctx.fillText(fitText(ctx, title, maxText), textX, titleTop);
    }
    ctx.shadowBlur = 0;
    if (artist) {
      ctx.font = ARTIST_FONT;
      ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
      ctx.fillText(fitText(ctx, artist, maxText), textX, artistTop);
    }

    // The clip's waveform, whitening as the clip plays.
    const peaks = info.waveform?.length ? info.waveform : null;
    if (peaks) {
      const count = Math.min(VIDEO_LAYOUT.waveformBars, peaks.length);
      const barW = VIDEO_LAYOUT.waveformBarWidth;
      const gap = VIDEO_LAYOUT.waveformBarGap;
      const waveH = VIDEO_LAYOUT.waveformHeight;
      const waveTop = artistTop + VIDEO_LAYOUT.artistSize + VIDEO_LAYOUT.waveformGap;
      const midY = waveTop + waveH / 2;
      const range = this.scene.range;
      const span = Math.max(1e-6, range.end - range.start);
      const progress = Math.max(0, Math.min(1, (songTime - range.start) / span));
      const litUpTo = progress * count;
      for (let i = 0; i < count; i += 1) {
        const amp = Math.max(0.08, Math.min(1, peaks[i] || 0));
        const h = Math.max(2, amp * waveH);
        const x = textX + i * (barW + gap);
        if (x + barW > textX + maxText) break;
        ctx.fillStyle = i < litUpTo ? "#ffffff" : "rgba(255, 255, 255, 0.32)";
        drawRoundedRect(ctx, x, midY - h / 2, barW, h, barW / 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  backgroundMediaTime(songTime) {
    return (Number(songTime) || 0) + this.scene.chartOffset - this.scene.videoOffset;
  }

  setBackgroundPlaying(playing) {
    this.backgroundVideo?.setPlaying?.(playing);
  }

  syncBackground(songTime) {
    this.backgroundVideo?.syncTo?.(this.backgroundMediaTime(songTime));
  }

  // Draw the composited frame at `songTime`. Frames drawn back-to-back (the
  // export loop, or live preview playback) advance the highway fill state;
  // a jump (scrub, new range, first frame) re-arms it at that time.
  // `backgroundFrame`: the worker's pre-decoded frame for this timestamp
  // (undefined asks the background source for it).
  async draw(songTime, { reset = false, backgroundFrame = undefined } = {}) {
    if (!this._prepared) await this.prepare();
    const time = Number.isFinite(Number(songTime)) ? Number(songTime) : 0;
    this._clockMs = time * 1000;
    const jumped = reset || this._lastDrawn == null || Math.abs(time - this._lastDrawn) > 0.75 || time < this._lastDrawn - 1e-4;

    let videoFrame = null;
    if (backgroundFrame !== undefined) {
      videoFrame = backgroundFrame;
    } else if (this.backgroundActive && this.backgroundVideo) {
      videoFrame = await this.backgroundVideo.frameCanvas(this.backgroundMediaTime(time));
    }

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.filter = "none";
    if (videoFrame) {
      ctx.drawImage(videoFrame, 0, 0, this.width, this.height);
      ctx.fillStyle = VIDEO_TINT;
      ctx.fillRect(0, 0, this.width, this.height);
    } else if (this.backgroundCanvas) {
      ctx.drawImage(this.backgroundCanvas, 0, 0, this.width, this.height);
    } else {
      ctx.fillStyle = "#0b0f1a";
      ctx.fillRect(0, 0, this.width, this.height);
    }

    for (const lane of this.lanes) {
      if (lane.kind === "vocals") {
        if (jumped) {
          lane.renderer.clearEffects?.();
          lane.renderer._lastTime = null;
        }
        lane.renderer.draw(time);
        this._drawVocalsMask(lane);
        ctx.drawImage(
          lane.canvas,
          lane.rect.x * this.sx,
          lane.rect.y * this.sy,
          lane.rect.w * this.sx,
          lane.rect.h * this.sy
        );
      } else {
        if (jumped) this._resetHighwayLane(lane, time);
        else this._advanceHighwayLane(lane, time);
        lane.renderer.draw(time);
        ctx.drawImage(
          lane.canvas,
          lane.rect.x * this.sx,
          lane.rect.y * this.sy,
          lane.rect.w * this.sx,
          lane.rect.h * this.sy
        );
      }
    }

    this._drawSongInfo(ctx, time);
    this._lastDrawn = time;
  }

  dispose() {
    for (const lane of this.lanes) this._disposeLane(lane);
    this.lanes = [];
    try {
      this.backgroundVideo?.dispose?.();
    } catch {
      // ignore
    }
    this.backgroundVideo = null;
    if (this.ownsCoverBitmap) {
      try {
        this.coverBitmap?.close?.();
      } catch {
        // ignore
      }
    }
    this.coverBitmap = null;
    this._prepared = false;
  }
}
