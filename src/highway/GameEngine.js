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
// Streaming (<audio>) mode: while scrubbing, element seeks are coalesced this
// tightly (the latest target wins), and the element's ~250ms-quantized
// currentTime readings ease into the interpolated clock instead of snapping.
const MEDIA_SEEK_COALESCE_MS = 50;
const STREAM_CLOCK_SNAP_SECONDS = 0.3;
const STREAM_CLOCK_EASE = 0.5;
// loadAudioUrl gives up waiting for metadata after this long.
const STREAM_METADATA_TIMEOUT_MS = 30000;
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
    // Streaming mode (a long song played from a URL through an <audio>
    // element wired into the same gain node, so volume & mute are identical).
    this.media = null;
    this.mediaSource = null;
    this.streamMode = false;
    // A windowed stem stream whose chunk at the playhead isn't decoded yet:
    // the element stays audible (unmuted) until it is, then the voice swaps
    // in with the usual crossfade.
    this._streamWait = null;
    this.durationHint = 0;
    // The smoothed stream clock: song time `_streamBase` at perf second
    // `_streamAt`, advancing at `speed` per real second between the element's
    // currentTime updates (which arrive only every ~250ms).
    this._streamBase = 0;
    this._streamAt = 0;
    this._streamPendingStart = false;
    this._leadInEndSongTime = 0;
    this._mediaMutedByVoice = false;
    this._mediaAbort = null;
    this._mediaSeekTimer = 0;
    this._mediaSeekPending = null;
    this._mediaSeekAt = 0;
    this._ownedBlobUrl = null;
    // Play mode: the host judges the notes itself, so nothing is flashed or
    // consumed on its own, and `onFrame(chartTime)` runs just before each draw.
    this.playMode = false;
    this.onFrame = null;
    // Claps on the hits (see hitClap.js), told of every start, jump and stop.
    this.clapper = null;
    this._lastProgressEmit = -1;
    this.pacer = new FramePacer();
    this._tick = this._tick.bind(this);
  }

  async loadAudio(arrayBuffer) {
    // Switching from a streaming take to a decoded one drops the element.
    this._detachMedia();
    this.streamMode = false;
    this.buffer = await this.decodeAudio(arrayBuffer);
  }

  _ensureGraph() {
    if (!this.audioCtx) this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (!this.gainNode) {
      this.gainNode = this.audioCtx.createGain();
      this._applyGain();
      this.gainNode.connect(this.audioCtx.destination);
    }
  }

  async decodeAudio(arrayBuffer) {
    this._ensureGraph();
    return this.audioCtx.decodeAudioData(arrayBuffer.slice(0));
  }

  // Streaming mode: play `url` (an autochart-media:// asset, a blob: URL, or
  // any media URL) through an <audio> element routed into the same gain node,
  // so volume and mute work exactly as in buffer mode. Resolves as soon as the
  // metadata is loaded (milliseconds on a 2-hour file, no whole-file decode);
  // `durationHint` covers the wait until then.
  async loadAudioUrl(url, { durationHint = 0, ownsUrl = false, timeoutMs = STREAM_METADATA_TIMEOUT_MS } = {}) {
    this._ensureGraph();
    this._stopSource();
    this._detachMedia();
    this.buffer = null;
    this.streamMode = true;
    const hint = Number(durationHint);
    this.durationHint = Number.isFinite(hint) && hint > 0 ? hint : 0;
    this._ownedBlobUrl = ownsUrl ? String(url) : null;
    const AudioCtor = typeof Audio !== "undefined" ? Audio : window.Audio;
    const media = new AudioCtor();
    this.media = media;
    this._mediaAbort = new AbortController();
    const { signal } = this._mediaAbort;
    const nowSec = () => performance.now() / 1000;
    media.preload = "auto";
    // Cross-origin media (autochart-media://) has to load in CORS mode, or
    // createMediaElementSource outputs silence; blob: URLs are same-origin.
    if (!/^blob:/i.test(String(url))) media.crossOrigin = "anonymous";
    media.preservesPitch = true;
    try { media.mozPreservesPitch = true; media.webkitPreservesPitch = true; } catch { /* vendor flags */ }
    // Loading puts the rate back to the default one.
    media.defaultPlaybackRate = this.speed;
    media.playbackRate = this.speed;
    media.muted = this._mediaMutedByVoice;
    media.addEventListener("loadedmetadata", () => this._resyncMediaClock(nowSec(), true), { signal });
    media.addEventListener("durationchange", () => this._resyncMediaClock(nowSec(), true), { signal });
    // currentTime only updates every ~250ms; between updates the clock is
    // interpolated from performance.now() (see _streamSongTime), so the
    // highway renders at full frame rate instead of stuttering.
    media.addEventListener("timeupdate", () => this._resyncMediaClock(nowSec(), false), { signal });
    media.addEventListener("seeked", () => {
      if (this._mediaSeekPending != null) { this._flushMediaSeek(); return; }
      this._resyncMediaClock(nowSec(), true);
    }, { signal });
    media.addEventListener("ended", () => {
      if (this.running) {
        this.pause();
        this.onEnded?.();
      }
    }, { signal });
    this.mediaSource = this.audioCtx.createMediaElementSource(media);
    this.mediaSource.connect(this.gainNode || this.audioCtx.destination);
    this._streamBase = this.pausedSongTime;
    this._streamAt = nowSec();
    this._streamPendingStart = false;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The audio stream took too long to load.")), timeoutMs);
      // Aborted (a swap or dispose while still loading): reject at once and
      // drop the timeout instead of hanging until it fires.
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("Audio stream loading was cancelled."));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      media.addEventListener("loadedmetadata", () => { clearTimeout(timer); resolve(); }, { signal, once: true });
      media.addEventListener("error", () => { clearTimeout(timer); reject(new Error("The audio stream could not be loaded.")); }, { signal, once: true });
      // Metadata may already be loaded synchronously (readyState >= 1).
      if (media.readyState >= 1) { clearTimeout(timer); resolve(); }
    });
    media.src = url;
    try { media.load(); } catch { /* src assignment already loads */ }
    await ready;
    return this;
  }

  // Swap one streaming take for another on the same timeline: keeps the
  // playhead and, if it was playing, keeps playing.
  async swapStream(url, options = {}) {
    const t = this.running ? this.songTime : this.pausedSongTime;
    const wasRunning = this.running;
    if (wasRunning) this.pause();
    await this.loadAudioUrl(url, options);
    this.pausedSongTime = Math.min(Math.max(0, t), this.duration || t);
    this.seek(this.pausedSongTime);
    if (wasRunning && this.pausedSongTime < this.duration) await this.play();
    return this;
  }

  // Pauses and releases the streaming element (src cleared, nodes
  // disconnected, an owned blob: URL revoked) so swapping or disposing leaks
  // neither memory nor audio.
  _detachMedia() {
    this._streamPendingStart = false;
    if (this._mediaSeekTimer) { clearTimeout(this._mediaSeekTimer); this._mediaSeekTimer = 0; }
    this._mediaSeekPending = null;
    this._mediaSeekAt = 0;
    if (this._mediaAbort) {
      try { this._mediaAbort.abort(); } catch { /* already aborted */ }
      this._mediaAbort = null;
    }
    const media = this.media;
    if (media) {
      try { media.pause(); } catch { /* already paused */ }
      try { media.removeAttribute("src"); media.load(); } catch { /* detached */ }
    }
    if (this.mediaSource) {
      try { this.mediaSource.disconnect(); } catch { /* already disconnected */ }
      this.mediaSource = null;
    }
    this.media = null;
    if (this._ownedBlobUrl) {
      try { URL.revokeObjectURL(this._ownedBlobUrl); } catch { /* not a blob URL */ }
      this._ownedBlobUrl = null;
    }
    this._streamBase = 0;
    this._streamAt = performance.now() / 1000;
  }

  _streamSongTime() {
    return this._streamBase + (performance.now() / 1000 - this._streamAt) * this.speed;
  }
  // Pulls the element's (quantized) currentTime into the interpolated clock:
  // big differences (a real seek) snap, small ones ease in with no visible step.
  _resyncMediaClock(now, hard) {
    // While a lead-in start is pending or an element seek is coalesced/in
    // flight, the element's currentTime is stale (pre-seek): resyncing here
    // would snap the clock backward.
    if (!this.media || !this.running || this._streamPendingStart
      || this._mediaSeekPending != null || this._mediaSeekTimer || this.media.seeking) return;
    const target = this.media.currentTime + this._sync;
    const current = this._streamBase + (now - this._streamAt) * this.speed;
    const err = target - current;
    if (hard || Math.abs(err) > STREAM_CLOCK_SNAP_SECONDS) {
      this._streamBase = target;
      this._streamAt = now;
    } else if (err !== 0) {
      this._streamBase = current + err * STREAM_CLOCK_EASE;
      this._streamAt = now;
    }
  }
  // A lead-in (play from below zero) waits out its silence on the wall clock,
  // then starts the element at 0.
  _maybeStartStreamAudio(now) {
    if (!this._streamPendingStart || !this.media) return;
    if (this._streamBase + (now - this._streamAt) * this.speed >= this._leadInEndSongTime) {
      this._streamPendingStart = false;
      this._assignMediaTime(0);
      this._mediaPlay();
      // A live stem solo starts only now, at the song's start — never during
      // the lead-in silence (the element runs muted underneath it).
      if (this.stream && this.audioCtx) {
        const at = this.audioCtx.currentTime + SWAP_AHEAD_SECONDS;
        if (this._startVoice(at, 0)) {
          this.sourceFade.gain.setValueAtTime(0, at);
          this.sourceFade.gain.linearRampToValueAtTime(1, at + SWAP_FADE_SECONDS);
          this._setMediaVoiceMuted(true);
        } else this._setMediaVoiceMuted(false);
      }
      this._resyncMediaClock(now, true);
    }
  }
  _mediaPlay() {
    const media = this.media;
    if (!media) return;
    try {
      const pending = media.play();
      // Interrupted by pause()/stop(): not an error.
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch { /* not ready yet */ }
  }
  _assignMediaTime(target) {
    const media = this.media;
    if (!media || !Number.isFinite(target)) return;
    if (Math.abs(media.currentTime - target) < 0.005) return;
    try { media.currentTime = target; } catch { /* metadata not ready */ }
  }
  // Coalesced element seek: the first goes through at once, further ones
  // within MEDIA_SEEK_COALESCE_MS collapse into a single trailing assignment,
  // so dragging the seekbar never queues overlapping seeks.
  _applyMediaSeek(target) {
    if (!this.media) return;
    if (this._mediaSeekTimer) { this._mediaSeekPending = target; return; }
    if (performance.now() - this._mediaSeekAt < MEDIA_SEEK_COALESCE_MS) {
      this._mediaSeekPending = target;
      this._mediaSeekTimer = setTimeout(() => this._flushMediaSeek(), MEDIA_SEEK_COALESCE_MS);
      return;
    }
    this._mediaSeekAt = performance.now();
    this._assignMediaTime(target);
  }
  _flushMediaSeek() {
    if (this._mediaSeekTimer) { clearTimeout(this._mediaSeekTimer); this._mediaSeekTimer = 0; }
    if (this._mediaSeekPending != null && this.media) {
      const target = this._mediaSeekPending;
      this._mediaSeekPending = null;
      this._mediaSeekAt = performance.now();
      this._assignMediaTime(target);
    }
  }
  _flushMediaSeekNow(target) {
    if (this._mediaSeekTimer) { clearTimeout(this._mediaSeekTimer); this._mediaSeekTimer = 0; }
    this._mediaSeekPending = null;
    this._assignMediaTime(target);
  }
  _setMediaVoiceMuted(muted) {
    this._mediaMutedByVoice = Boolean(muted);
    if (this.media) this.media.muted = this._mediaMutedByVoice;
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
    return { ...note, index, judged: false, result: null, sustainDropped: false, sustainDropStartedAt: null, sustainHoldGraceUntil: 0, visualHeld: false };
  }
  reset() {
    this.pausedSongTime = 0;
    this.playOffset = 0;
    this.paused = false;
    if (this.streamMode && this.media && !this.running) {
      this._assignMediaTime(0);
      this._streamBase = 0;
      this._streamAt = performance.now() / 1000;
      this._streamPendingStart = false;
    }
    this._rearmNotes(0);
    this._emitProgress(true);
  }

  get duration() {
    if (this.streamMode) {
      const d = this.media && Number.isFinite(this.media.duration) ? this.media.duration : 0;
      return d > 0 ? d : (this.durationHint || this.visualDuration);
    }
    return this.buffer ? this.buffer.duration : this.visualDuration;
  }
  // Any mounted audio, decoded or streaming.
  get hasAudio() { return Boolean(this.buffer || this.media); }
  get _reportedLatency() {
    return (Number(this.audioCtx?.baseLatency) || 0) + (Number(this.audioCtx?.outputLatency) || 0);
  }
  get _sync() { return -this._latency * this.speed - this.chartOffset; }
  get songTime() {
    if (!this.running || !this.audioCtx) return this.pausedSongTime;
    if (this.streamMode) return this._streamSongTime();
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
    const now = performance.now() / 1000;
    const elapsed = Math.max(0, now - this._clockUpdatedAt);
    this._clockUpdatedAt = now;
    this._followLatency(now, elapsed);
    if (this.streamMode) {
      // The stream clock is interpolated from performance.now() between the
      // element's currentTime events (handled in loadAudioUrl); here only the
      // pending lead-in start is checked.
      this._maybeStartStreamAudio(now);
      return;
    }
    if (this.audioCtx.currentTime < this.startCtxTime - this._leadIn) {
      this._clockOffset = null;
      return;
    }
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
    if (this.streamMode) {
      const ts = this.audioCtx?.getOutputTimestamp?.();
      if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
        return this.chartTimeAtPerformanceTime(ts.performanceTime + (heardCtx - ts.contextTime) * 1000);
      }
      const pos = this.media ? this.media.currentTime + Math.max(0, heardCtx - (this.audioCtx?.currentTime || 0)) * this.speed : 0;
      return pos - this.chartOffset - this.chartTimeOffset;
    }
    return Math.max(-this._leadIn, heardCtx - this.startCtxTime) * this.speed + this.playOffset - this.chartOffset - this.chartTimeOffset;
  }
  // The same at a performance.now() timestamp in ms, on the smoothed line the highway itself is drawn from.
  chartTimeAtPerformanceTime(perfMs) {
    if (!this.running || !this.audioCtx) return this.chartTime;
    if (this.streamMode) return (perfMs / 1000 - this._streamAt) * this.speed + this._streamBase - this.chartTimeOffset;
    if (this._clockOffset !== null) return (perfMs / 1000) * this.speed + this._clockOffset - this.chartTimeOffset;
    return this.chartTime;
  }

  // `offset` below zero (only from a lead-in, see seekLeadIn) starts the audio that much later, from its start.
  _startSource(offset) {
    if (!this.buffer || !this.audioCtx) return;
    this._leadIn = Math.max(0, -offset) / this.speed;
    const startAt = this.audioCtx.currentTime + Math.max(0.1, this.clapper?.headStart || 0) + this._leadIn;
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
    if (!stream && !this.buffer) {
      // Streaming mode with no live stem: the <audio> element itself is the voice.
      this.sourceFade.disconnect();
      this.sourceFade = null;
      return false;
    }
    if (stream) {
      // Stretched, the sound is opened a little early to land in time.
      const wanted = Math.round(offset * stream.rate);
      const start = this.speed === 1 ? wanted : Math.max(0, wanted - stretchLead(this.speed, stream.rate));
      // A windowed stream (a streaming song's stem) serves its samples from
      // decoded windows: if the one at `start` isn't there yet, don't start
      // the voice (the element keeps playing unmuted) and swap in once it
      // is, so the listener never gets a silent hole.
      if (typeof stream.readyAt === "function") {
        const pending = stream.readyAt(start);
        if (pending) {
          this.sourceFade.disconnect();
          this.sourceFade = null;
          this._armStreamWait(stream, pending);
          return false;
        }
      }
      const opened = stream.open(start);
      if (wanted >= opened.total) {
        this.sourceFade.disconnect();
        this.sourceFade = null;
        this.voice = null;
        return false;
      }
      // Counted in samples heard from `at` on.
      const heard = this.speed === 1
        ? { total: opened.total - start, render: (count) => opened.render(count), get misses() { return opened.misses || 0; } }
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

  // One waiter, for the window asked for last (a later seek replaces it):
  // when that window is decoded, swap the voice in (crossfaded, element
  // muted) if still playing that stream.
  _armStreamWait(stream, pending) {
    if (this._streamWait && this._streamWait.stream === stream && this._streamWait.pending === pending) return;
    const wait = { stream, pending };
    this._streamWait = wait;
    Promise.resolve(pending).then(() => {
      if (this._streamWait === wait) this._streamWait = null;
      if (this.running && this.stream === stream && this.streamMode && !this._streamPendingStart) {
        this._swapStreamVoice();
      }
    }, () => {
      if (this._streamWait === wait) this._streamWait = null;
    });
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
    if (this.streamMode) {
      // Switching from a streaming take to a decoded one: keep the playhead
      // and playing state, drop the element (see _detachMedia).
      const t = this.running ? this.songTime : this.pausedSongTime;
      const wasRunning = this.running;
      if (wasRunning) this.pause();
      this._detachMedia();
      this.streamMode = false;
      this.buffer = buffer;
      this.pausedSongTime = Math.min(Math.max(0, t), buffer?.duration || t);
      this._rearmNotes(this.chartTime);
      this.renderer.draw(this.chartTime);
      if (wasRunning && this.pausedSongTime < this.duration) this.play().catch(() => {});
      return;
    }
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
    if (this.streamMode) return this._swapStreamVoice();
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
  // Streaming mode: a live stem stream plays through the pumped voice chunks
  // while the <audio> element keeps running muted (so the clock and an
  // unsolo carry on seamlessly); with no stream, the element is unmuted again.
  _swapStreamVoice() {
    if (!this.running || !this.media || !this.audioCtx) return;
    // During a lead-in the stem starts with the song (_maybeStartStreamAudio
    // reads this.stream then), never in the silence before it.
    if (this._streamPendingStart) return;
    const now = performance.now() / 1000;
    const t = this._streamBase + (now - this._streamAt) * this.speed;
    const mediaPos = Math.min(Math.max(0, t - this._sync), this.duration || Infinity);
    const at = this.audioCtx.currentTime + SWAP_AHEAD_SECONDS;
    this._endVoice(at);
    if (this.stream && this._startVoice(at, mediaPos)) {
      this.sourceFade.gain.setValueAtTime(0, at);
      this.sourceFade.gain.linearRampToValueAtTime(1, at + SWAP_FADE_SECONDS);
      this._setMediaVoiceMuted(true);
      return;
    }
    this._setMediaVoiceMuted(false);
    if (!this.voice) this._stopStreamTimer();
  }
  // Plays on at `speed` times real speed, at the same pitch. While playing
  // the new speed comes in where the old one is, crossfaded.
  setSpeed(speed) {
    const next = Math.max(SPEED_MIN, Math.min(SPEED_MAX, Number(speed) || 1));
    if (next === this.speed) return;
    if (this.streamMode) {
      const now = performance.now() / 1000;
      const t = this.running ? this._streamBase + (now - this._streamAt) * this.speed : this.pausedSongTime;
      this.speed = next;
      if (this.media) {
        // The element changes rate at the same pitch; the interpolated clock
        // is re-anchored so it carries on from the same song time.
        this.media.playbackRate = next;
        this.media.preservesPitch = true;
        try { this.media.mozPreservesPitch = true; this.media.webkitPreservesPitch = true; } catch { /* vendor flags */ }
      }
      if (this.running) {
        this._streamBase = t;
        this._streamAt = now;
        this.pacer.restart();
        if (this.voice) {
          // A live stem is stretched in software (WSOLA): restart its chunks
          // at the new speed, crossfaded.
          // If its window isn't decoded yet, the element is heard meanwhile.
          this._swapStreamVoice();
        }
        this.clapper?.retime();
      }
      return;
    }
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
    this.clapper?.retime();
    if (!this._startVoice(at, offset)) return;
    this.sourceFade.gain.setValueAtTime(0, at);
    this.sourceFade.gain.linearRampToValueAtTime(1, at + SWAP_FADE_SECONDS);
    if (!this.voice) this._stopStreamTimer();
  }
  async play() {
    if (this.streamMode) return this._playStream();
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
    this.clapper?.restart();
    this.rafId = requestAnimationFrame(this._tick);
  }
  // Streaming transport: the clock is anchored at the paused playhead and
  // interpolated from performance.now(); the element seeks to the matching
  // position and plays (after any lead-in silence, waited out on the clock).
  async _playStream() {
    const media = this.media;
    if (!media || this.running) return;
    this._ensureGraph();
    if (this.audioCtx.state === "suspended") await this.audioCtx.resume().catch(() => {});
    if (this.pausedSongTime >= this.duration) this.seek(0);
    this._holdLatency();
    const p = this.pausedSongTime;
    const now = performance.now() / 1000;
    if (p < 0) {
      // Lead-in: the clock runs from below zero on the wall clock; the audio
      // itself starts at 0 once the silence has played out (checked per frame).
      this._streamBase = p;
      this._streamAt = now;
      this._streamPendingStart = true;
      this._leadInEndSongTime = this._sync;
      this._assignMediaTime(0);
    } else {
      this._streamPendingStart = false;
      this._streamBase = p;
      this._streamAt = now;
      const target = Math.min(Math.max(0, p - this._sync), this.duration || Infinity);
      this._flushMediaSeekNow(target);
      this._mediaPlay();
    }
    // A live stem solo plays in place of the element's own audio (muted
    // below). During a lead-in (p < 0) the voice waits: the silence plays out
    // first and the stem starts in _maybeStartStreamAudio.
    if (this.stream) {
      if (p < 0) {
        this._setMediaVoiceMuted(false);
      } else {
        const at = this.audioCtx.currentTime + SWAP_AHEAD_SECONDS;
        const mediaPos = Math.min(Math.max(0, p - this._sync), this.duration || Infinity);
        if (this._startVoice(at, mediaPos)) {
          this.sourceFade.gain.setValueAtTime(0, at);
          this.sourceFade.gain.linearRampToValueAtTime(1, at + SWAP_FADE_SECONDS);
          this._setMediaVoiceMuted(true);
        } else this._setMediaVoiceMuted(false);
      }
    } else {
      // No stem solo: the element's own audio (a pause with a solo had left
      // it muted).
      this._setMediaVoiceMuted(false);
    }
    this.paused = false;
    this.running = true;
    this.pacer.restart();
    this.clapper?.restart();
    this.rafId = requestAnimationFrame(this._tick);
  }
  pause() {
    if (!this.running) return;
    this.pausedSongTime = this.songTime;
    this.paused = true;
    if (this.streamMode && this.media) {
      try { this.media.pause(); } catch { /* already paused */ }
    }
    this._haltLoop();
    this.renderer.draw(this.chartTime);
    this._emitProgress(true);
  }

  seek(globalTime) {
    const t = Math.min(Math.max(0, Number(globalTime) || 0), this.duration);
    this.pausedSongTime = t;
    this._rearmNotes(t - this.chartTimeOffset);
    if (this.streamMode && this.media) {
      const target = Math.min(Math.max(0, t - this._sync), this.duration || Infinity);
      if (this.running) {
        // The highway follows the drag instantly; the element seek is
        // coalesced and never blocks the draw waiting for `seeked`.
        this._streamBase = t;
        this._streamAt = performance.now() / 1000;
        if (this._streamPendingStart) {
          // Seeking out of the lead-in: the silence is skipped, so the
          // element starts at the target right away.
          this._streamPendingStart = false;
          this._flushMediaSeekNow(target);
          this._mediaPlay();
        } else {
          this._applyMediaSeek(target);
        }
        // A live stem solo restarts at the new position (it would otherwise
        // keep playing at the old one).
        if (this.stream) this._swapStreamVoice();
        this.pacer.restart();
      } else {
        // Paused scrubbing coalesces like the playing path; play() flushes
        // the pending seek to the exact position before the audio starts.
        this._applyMediaSeek(target);
        this.renderer.draw(t - this.chartTimeOffset);
      }
    } else if (this.running) {
      this._stopSource();
      this._startSource(Math.min(Math.max(0, t - this._sync), this.duration));
      this.pacer.restart();
    } else this.renderer.draw(t - this.chartTimeOffset);
    if (this.running) this.clapper?.restart();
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
    if (this.streamMode && this.media) {
      try { this.media.pause(); this.media.currentTime = 0; } catch { /* not ready */ }
      this._streamBase = 0;
      this._streamAt = performance.now() / 1000;
      this._streamPendingStart = false;
    }
    this._rearmNotes(0);
  }
  _haltLoop() {
    this.running = false;
    this._streamWait = null;
    this._clockOffset = null;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this._stopSource();
    this.clapper?.halt();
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
    this._detachMedia();
    this.clapper?.dispose();
    this.gainNode?.disconnect();
    this.audioCtx?.close().catch(() => {});
  }
  // Alias for callers that speak of destroying the transport.
  destroy() { this.dispose(); }
  setVolume(value) {
    const n = Number(value);
    this.volume = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    this._applyGain();
  }
  _applyGain() { if (this.gainNode) this.gainNode.gain.value = this.muted ? 0 : this.volume; }
}
