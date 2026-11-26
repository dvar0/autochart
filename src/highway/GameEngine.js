import { bufferStream, stretchLead, stretchOpened } from "./timeStretch.js";
import { FramePacer } from "./framePacer.js";

// Owns the audio clock and visual highway animation. This transport is not a
// playable instrument: it has no keyboard, guitar, HID, gamepad, score,
// hit-window, or gameplay input support.

// The scroll may lean this far off real speed to follow the audio clock, which
// is too little to see. Bigger gaps are a real stall and snap instead.
const CLOCK_MAX_LEAN = 0.02;
const CLOCK_SMOOTHING_SECONDS = 0.25;
const CLOCK_SNAP_SECONDS = 0.08;
// Reported output latency swings by 200ms for several seconds while a suspended
// sink wakes, with the audio itself perfectly steady. Only a reading that holds
// still counts: small changes then ease in, big ones are a real device change.
const LATENCY_STEADY_SECONDS = 1;
const LATENCY_STEADY_RANGE = 0.005;
const LATENCY_EASE_PER_SECOND = 0.01;
const LATENCY_JUMP_SECONDS = 0.1;
// Swapping audio on the same timeline (a stem for the song): the new audio
// comes in this far ahead, crossfading over FADE so there's no click.
const SWAP_AHEAD_SECONDS = 0.04;
const SWAP_FADE_SECONDS = 0.025;
// A live stem stream (setStream) is made a chunk at a time, this far ahead of
// what's heard; a hidden window's timers may fire only once a second.
const STREAM_CHUNK = 8192;
const STREAM_AHEAD_SECONDS = 0.6;
const STREAM_AHEAD_HIDDEN_SECONDS = 2.5;
const STREAM_TICK_MS = 50;
// Visible, a pump makes one chunk (a few ms of work), so a switch never costs
// a frame; it makes more only when what's queued is about to run out.
const STREAM_LOW_SECONDS = 0.12;
// Slowed down (or sped up), the audio keeps its pitch (timeStretch.js).
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 1.5;

export function rearmVisualNotes(notes, chartTime, renderer = null) {
  if (renderer) renderer.clearEffects?.();
  let next = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    note.judged = false;
    note.result = null;
    note.ghosted = false;
    note.sustainDropped = false;
    note.sustainDropStartedAt = null;
    note.sustainHoldGraceUntil = 0;
    note.visualHeld = false;
    if (note.time < chartTime) {
      next = i + 1;
      note.judged = true;
      note.result = "perfect";
      note.visualHeld = note.sustain > 0 && note.endTime > chartTime;
    }
  }
  return next;
}

export function advanceVisualNotes(notes, cursor, chartTime, renderer) {
  // Tracks are time sorted. Only visit newly crossed notes each frame.
  while (cursor < notes.length) {
    const note = notes[cursor];
    if (note.time > chartTime) break;
    cursor++;
    note.judged = true;
    note.result = "perfect";
    note.visualHeld = note.sustain > 0 && note.endTime > chartTime;
    const lanes = note.open ? [0, 1, 2, 3, 4] : note.frets;
    for (let i = 0; i < lanes.length; i++) renderer.flashLane?.(lanes[i], note.time);
    if (note.kick) renderer.flashLane?.("kick", note.time);
  }
  return cursor;
}

export class GameEngine {
  constructor(renderer) {
    this.renderer = renderer;
    this.audioCtx = null;
    this.buffer = null;
    this.visualDuration = 0;
    this.source = null;
    this.sourceFade = null;
    this.stream = null;
    this.voice = null;
    this._streamTimer = 0;
    this.gainNode = null;
    this.muted = false;
    this.volume = 1;
    this.chartOffset = 0;
    this.chartTimeOffset = 0;
    // Song seconds per real second.
    this.speed = 1;
    this.notes = [];
    this._nextNote = 0;
    this.running = false;
    this.rafId = null;
    this.startCtxTime = 0;
    this.playOffset = 0;
    this.pausedSongTime = 0;
    // Seconds of silence before the audio starts (play mode's lead-in): the clock runs from below zero meanwhile.
    this._leadIn = 0;
    this._clockOffset = null;
    this._clockUpdatedAt = 0;
    this._latency = 0;
    this._latencyReading = 0;
    this._latencyReadingSince = 0;
    this.onProgress = null;
    this.onEnded = null;
    // Play mode: the host judges the notes itself, so nothing is flashed or
    // consumed on its own, and `onFrame(chartTime)` runs just before each draw.
    this.playMode = false;
    this.onFrame = null;
    this._lastProgressEmit = -1;
    this.pacer = new FramePacer();
    this._tick = this._tick.bind(this);
  }

  async loadAudio(arrayBuffer) {
    this.buffer = await this.decodeAudio(arrayBuffer);
  }

  async decodeAudio(arrayBuffer) {
    if (!this.audioCtx) this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (!this.gainNode) {
      this.gainNode = this.audioCtx.createGain();
      this._applyGain();
      this.gainNode.connect(this.audioCtx.destination);
    }
    return this.audioCtx.decodeAudioData(arrayBuffer.slice(0));
  }

  setTrack(track) {
    const at = this.songTime;
    this.chartOffset = Number(track.song?.offset) || 0;
    this.notes = (track.notes || []).map((note, index) => this._freshNote(note, index));
    const lastNote = this.notes[this.notes.length - 1];
    this.visualDuration = Math.max(0, Number(track.visualDuration) || 0, Number(track.duration) || 0, lastNote?.endTime || lastNote?.time || 0);
    this.renderer.setNotes(this.notes);
    if (!this.running) this.pausedSongTime = at;
    this._rearmNotes(this.chartTime, false);
  }

  _freshNote(note, index) {
    return { ...note, index, judged: false, result: null, ghosted: false, sustainDropped: false, sustainDropStartedAt: null, sustainHoldGraceUntil: 0, visualHeld: false };
  }
  reset() {
    this.pausedSongTime = 0;
    this.playOffset = 0;
    this.paused = false;
    this._rearmNotes(0);
    this._emitProgress(true);
  }

  get duration() { return this.buffer ? this.buffer.duration : this.visualDuration; }
  get _reportedLatency() {
    return (Number(this.audioCtx?.baseLatency) || 0) + (Number(this.audioCtx?.outputLatency) || 0);
  }
  get _sync() { return -this._latency * this.speed - this.chartOffset; }
  get songTime() {
    if (!this.running || !this.audioCtx) return this.pausedSongTime;
    if (this._clockOffset !== null) return (performance.now() / 1000) * this.speed + this._clockOffset;
    return this._rawSongTime();
  }
  _rawSongTime() {
    // The source is scheduled ahead to avoid audio underruns. Hold the visual
    // clock at the requested position until it starts; never rewind on play.
    // With a lead-in the clock runs below zero, counting down to the audio's start.
    return Math.max(-this._leadIn, this.audioCtx.currentTime - this.startCtxTime) * this.speed + this.playOffset + this._sync;
  }
  _updateClock() {
    if (!this.running || !this.audioCtx) return;
    if (this.audioCtx.currentTime < this.startCtxTime - this._leadIn) {
      this._clockOffset = null;
      return;
    }
    const now = performance.now() / 1000;
    const elapsed = Math.max(0, now - this._clockUpdatedAt);
    this._clockUpdatedAt = now;
    this._followLatency(now, elapsed);
    const offset = this._rawSongTime() - now * this.speed;
    if (this._clockOffset === null || Math.abs(offset - this._clockOffset) > CLOCK_SNAP_SECONDS * this.speed) {
      this._clockOffset = offset;
      return;
    }
    const error = offset - this._clockOffset;
    const lean = CLOCK_MAX_LEAN * elapsed * this.speed;
    this._clockOffset += Math.max(-lean, Math.min(lean, error * (1 - Math.exp(-elapsed / CLOCK_SMOOTHING_SECONDS))));
  }
  _holdLatency() {
    this._latency = this._latencyReading = this._reportedLatency;
    this._latencyReadingSince = performance.now() / 1000;
  }
  _followLatency(now, elapsed) {
    const reading = this._reportedLatency;
    if (Math.abs(reading - this._latencyReading) > LATENCY_STEADY_RANGE) {
      this._latencyReading = reading;
      this._latencyReadingSince = now;
      return;
    }
    if (now - this._latencyReadingSince < LATENCY_STEADY_SECONDS) return;
    const change = this._latencyReading - this._latency;
    const ease = LATENCY_EASE_PER_SECOND * elapsed;
    this._latency = Math.abs(change) > LATENCY_JUMP_SECONDS
      ? this._latencyReading
      : this._latency + Math.max(-ease, Math.min(ease, change));
  }
  setChartTimeOffset(seconds) {
    const n = Number(seconds);
    this.chartTimeOffset = Number.isFinite(n) ? n : 0;
  }
  get chartTime() { return this.songTime - this.chartTimeOffset; }

  // Chart time at another instant, for judging input timestamps (see lib/play/clock.js).
  // Note times from YARG's loader are tempo-map times with no song offset, i.e. the same timeline as chartTime
  // (the .chart `Offset` is applied here, through chartOffset, to the audio side only).
  // The audio being heard at context time `heardCtx` (seconds): an AudioContext.getOutputTimestamp().contextTime,
  // which is already past the output latency, so no latency is subtracted here (chartTime does that through _sync).
  chartTimeAtOutputTime(heardCtx) {
    return Math.max(-this._leadIn, heardCtx - this.startCtxTime) * this.speed + this.playOffset - this.chartOffset - this.chartTimeOffset;
  }
  // The same at a performance.now() timestamp in ms, on the smoothed line the highway itself is drawn from.
  chartTimeAtPerformanceTime(perfMs) {
    if (!this.running || !this.audioCtx) return this.chartTime;
    if (this._clockOffset !== null) return (perfMs / 1000) * this.speed + this._clockOffset - this.chartTimeOffset;
    return this.chartTime;
  }

  // `offset` below zero (only from a lead-in, see seekLeadIn) starts the audio that much later, from its start.
  _startSource(offset) {
    if (!this.buffer || !this.audioCtx) return;
    this._leadIn = Math.max(0, -offset) / this.speed;
    const startAt = this.audioCtx.currentTime + 0.1 + this._leadIn;
    this._startVoice(startAt, Math.max(0, offset));
    this.startCtxTime = startAt;
    this.playOffset = Math.max(0, offset);
    this._clockOffset = null;
  }
  // What's heard from `offset` (seconds of the loaded audio's timeline) at
  // context time `at`: the buffer, or the live stem stream in its place. At
  // another speed either one is made a chunk at a time, stretched.
  _startVoice(at, offset) {
    const ctx = this.audioCtx;
    this.sourceFade = ctx.createGain();
    this.sourceFade.connect(this.gainNode || ctx.destination);
    const stream = this.stream || (this.speed !== 1 && this.buffer ? bufferStream(this.buffer) : null);
    if (stream) {
      // Stretched, the sound is opened a little early to land in time.
      const wanted = Math.round(offset * stream.rate);
      const start = this.speed === 1 ? wanted : Math.max(0, wanted - stretchLead(this.speed, stream.rate));
      const opened = stream.open(start);
      if (wanted >= opened.total) {
        this.sourceFade.disconnect();
        this.sourceFade = null;
        this.voice = null;
        return false;
      }
      // Counted in samples heard from `at` on.
      const heard = this.speed === 1
        ? { total: opened.total - start, render: (count) => opened.render(count) }
        : stretchOpened(opened, start, this.speed, stream.rate);
      this.voice = { fade: this.sourceFade, nodes: [], at, next: 0, stream: heard, rate: stream.rate };
      this.source = null;
      this._pumpStream();
      this._startStreamTimer();
      return true;
    }
    this.voice = null;
    if (offset >= this.buffer.duration) {
      this.sourceFade.disconnect();
      this.sourceFade = null;
      return false;
    }
    this.source = ctx.createBufferSource();
    this.source.buffer = this.buffer;
    this.source.connect(this.sourceFade);
    this.source.start(at, offset);
    return true;
  }
  // Fades out what's playing from `at` (or stops it now), and lets it go.
  _endVoice(at = null) {
    const fade = this.sourceFade;
    const nodes = this.voice ? this.voice.nodes : this.source ? [this.source] : [];
    this.source = null;
    this.sourceFade = null;
    this.voice = null;
    if (!fade) return;
    if (at === null) {
      for (const node of nodes) {
        try { node.stop(); } catch { /* already stopped */ }
        node.disconnect();
      }
      fade.disconnect();
      return;
    }
    fade.gain.setValueAtTime(1, at);
    fade.gain.linearRampToValueAtTime(0, at + SWAP_FADE_SECONDS);
    for (const node of nodes) {
      try { node.stop(at + SWAP_FADE_SECONDS + 0.01); } catch { /* already stopped */ }
    }
    const ms = (at - this.audioCtx.currentTime + SWAP_FADE_SECONDS + 0.2) * 1000;
    setTimeout(() => {
      for (const node of nodes) node.disconnect();
      fade.disconnect();
    }, Math.max(0, ms));
  }
  _stopSource() {
    this._endVoice();
    this._stopStreamTimer();
  }

  // Schedules the stream's chunks until a little past what's being heard.
  _pumpStream() {
    const voice = this.voice;
    if (!voice || !this.audioCtx) return;
    const ctx = this.audioCtx;
    const ahead = typeof document !== "undefined" && document.hidden ? STREAM_AHEAD_HIDDEN_SECONDS : STREAM_AHEAD_SECONDS;
    const heard = Math.max(0, ctx.currentTime - voice.at);
    const until = Math.min(voice.stream.total, Math.round((heard + ahead) * voice.rate));
    const budget = typeof document !== "undefined" && document.hidden ? Infinity : 1;
    for (let made = 0; voice.next < until; made += 1) {
      if (made >= budget && voice.at + voice.next / voice.rate - ctx.currentTime > STREAM_LOW_SECONDS) break;
      const count = Math.min(STREAM_CHUNK, voice.stream.total - voice.next);
      const { left, right } = voice.stream.render(count);
      const buffer = ctx.createBuffer(2, count, voice.rate);
      buffer.copyToChannel(left, 0);
      buffer.copyToChannel(right, 1);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(voice.fade);
      const when = voice.at + voice.next / voice.rate;
      // Late (a stalled timer): skip into the chunk so it stays in time.
      const late = ctx.currentTime - when;
      if (late > 0) node.start(ctx.currentTime, late);
      else node.start(when);
      node.onended = () => {
        const i = voice.nodes.indexOf(node);
        if (i >= 0) voice.nodes.splice(i, 1);
        node.disconnect();
      };
      voice.nodes.push(node);
      voice.next += count;
    }
  }
  _startStreamTimer() {
    if (this._streamTimer) return;
    this._streamTimer = setInterval(() => {
      if (!this.voice) return this._stopStreamTimer();
      this._pumpStream();
      return undefined;
    }, STREAM_TICK_MS);
  }
  _stopStreamTimer() {
    clearInterval(this._streamTimer);
    this._streamTimer = 0;
  }

  // Other audio on the same timeline in place of what's loaded (a stem for
  // the song, or back): while playing, it comes in right where the old one
  // is, with a short crossfade, and the clock carries on untouched.
  swapBuffer(buffer) {
    this.buffer = buffer;
    this._swapVoice();
  }
  // A stem heard live in place of the buffer (null: back to the buffer).
  // stream: { key, rate, open(startSample) -> { total, render(count) } },
  // on the loaded buffer's timeline. The buffer still sets the duration.
  setStream(stream) {
    if ((stream?.key || null) === (this.stream?.key || null)) return;
    this.stream = stream || null;
    this._swapVoice();
  }
  _swapVoice() {
    if (!this.running || !this.sourceFade || !this.audioCtx) return;
    const ctx = this.audioCtx;
    const at = Math.max(ctx.currentTime + SWAP_AHEAD_SECONDS, this.startCtxTime);
    const offset = (at - this.startCtxTime) * this.speed + this.playOffset;
    this._endVoice(at);
    if (!this._startVoice(at, offset)) return;
    this.sourceFade.gain.setValueAtTime(0, at);
    this.sourceFade.gain.linearRampToValueAtTime(1, at + SWAP_FADE_SECONDS);
    if (!this.voice) this._stopStreamTimer();
  }
  // Plays on at `speed` times real speed, at the same pitch. While playing
  // the new speed comes in where the old one is, crossfaded.
  setSpeed(speed) {
    const next = Math.max(SPEED_MIN, Math.min(SPEED_MAX, Number(speed) || 1));
    if (next === this.speed) return;
    if (!this.running || !this.audioCtx || this.audioCtx.currentTime < this.startCtxTime) {
      if (this.running) {
        // Not heard yet: start again from the same place at the new speed.
        const at = this.songTime;
        this._haltLoop();
        this.speed = next;
        this.pausedSongTime = at;
        this.play();
        return;
      }
      this.speed = next;
      return;
    }
    this.pacer.restart();
    const ctx = this.audioCtx;
    const at = ctx.currentTime + SWAP_AHEAD_SECONDS;
    const offset = (at - this.startCtxTime) * this.speed + this.playOffset;
    this._endVoice(at);
    this.speed = next;
    this.startCtxTime = at;
    this.playOffset = offset;
    this._leadIn = 0;
    this._clockOffset = null;
    if (!this._startVoice(at, offset)) return;
    this.sourceFade.gain.setValueAtTime(0, at);
    this.sourceFade.gain.linearRampToValueAtTime(1, at + SWAP_FADE_SECONDS);
    if (!this.voice) this._stopStreamTimer();
  }
  async play() {
    if (!this.buffer || this.running) return;
    if (this.audioCtx.state === "suspended") await this.audioCtx.resume();
    if (this.pausedSongTime >= this.duration) this.seek(0);
    this._holdLatency();
    // A playhead below zero (a lead-in, also one paused part way) plays that much silence first.
    const offset = this.pausedSongTime - this._sync;
    this._startSource(Math.min(this.pausedSongTime < 0 ? offset : Math.max(0, offset), this.duration));
    this.paused = false;
    this.running = true;
    this.pacer.restart();
    this.rafId = requestAnimationFrame(this._tick);
  }
  pause() {
    if (!this.running) return;
    this.pausedSongTime = this.songTime;
    this.paused = true;
    this._haltLoop();
    this.renderer.draw(this.chartTime);
    this._emitProgress(true);
  }
  togglePause() { if (this.running) this.pause(); else this.play(); }

  seek(globalTime) {
    const t = Math.min(Math.max(0, Number(globalTime) || 0), this.duration);
    this.pausedSongTime = t;
    this._rearmNotes(t - this.chartTimeOffset);
    if (this.running) {
      this._stopSource();
      this._startSource(Math.min(Math.max(0, t - this._sync), this.duration));
      this.pacer.restart();
    } else this.renderer.draw(t - this.chartTimeOffset);
    this._emitProgress(true);
  }

  // Play mode: like seek, but `globalTime` may be below zero (before the song's start), so a chart whose notes
  // come right away still scrolls in before the first one. Play then waits that long, silent, before the audio.
  seekLeadIn(globalTime) {
    const t = Number(globalTime) || 0;
    if (t >= 0 || this.running) return this.seek(t);
    this.pausedSongTime = t;
    this._rearmNotes(t - this.chartTimeOffset);
    this.renderer.draw(t - this.chartTimeOffset);
    this._emitProgress(true);
  }

  _rearmNotes(chartTime, clearEffects = true) {
    this._nextNote = rearmVisualNotes(this.notes, chartTime, clearEffects ? this.renderer : null);
  }
  _advanceVisualNotes(chartTime) {
    if (this.playMode) return;
    this._nextNote = advanceVisualNotes(this.notes, this._nextNote, chartTime, this.renderer);
  }
  stop() {
    this._haltLoop();
    this.paused = false;
    this.pausedSongTime = 0;
    this.playOffset = 0;
    this._leadIn = 0;
    this._rearmNotes(0);
  }
  _haltLoop() {
    this.running = false;
    this._clockOffset = null;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this._stopSource();
  }
  _emitProgress(force) {
    if (!this.onProgress) return;
    const t = this.songTime;
    if (force || Math.abs(t - this._lastProgressEmit) >= 0.05) {
      this._lastProgressEmit = t;
      this.onProgress(t, this.duration);
    }
  }
  // Every frame runs the clock, onFrame and the notes; the pacer may skip the draw.
  _tick(ts) {
    if (!this.running) return;
    this._updateClock();
    const t = this.songTime;
    try {
      this.onFrame?.(this.chartTime);
      this._advanceVisualNotes(this.chartTime);
      if (this.pacer.frame(ts, typeof document !== "undefined" && document.hidden)) this.renderer.draw(this.chartTime);
      this._emitProgress(false);
    } catch (error) {
      if (!this._loopErrLogged) {
        this._loopErrLogged = true;
        console.error("[highway] visual render loop error (continuing):", error);
      }
    }
    if (this.duration && t >= this.duration) {
      this.pause();
      this.onEnded?.();
      return;
    }
    this.rafId = requestAnimationFrame(this._tick);
  }
  setMuted(on) { this.muted = Boolean(on); this._applyGain(); }
  dispose() {
    this.stop();
    this.gainNode?.disconnect();
    this.audioCtx?.close().catch(() => {});
  }
  setVolume(value) {
    const n = Number(value);
    this.volume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    this._applyGain();
  }
  _applyGain() { if (this.gainNode) this.gainNode.gain.value = this.muted ? 0 : this.volume; }
}
