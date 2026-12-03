#!/usr/bin/env node
// GameEngine streaming-mode contract: a streaming <audio> transport for long
// songs — instant ready from metadata, a performance.now()-interpolated clock
// between the element's ~250ms currentTime updates, coalesced fast seeks, lead-in
// silence, playbackRate speed, live-stem solo over a muted element, and clean
// swaps/dispose between buffer and streaming takes.
// Run with node scripts/test-game-engine-stream.cjs.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");

// --- controllable clock & frame loop ---
let nowMs = 100000;
Object.defineProperty(globalThis, "performance", {
  value: { now: () => nowMs },
  configurable: true,
});
let rafQueue = [];
let rafSeq = 0;
global.requestAnimationFrame = (cb) => {
  rafQueue.push({ id: ++rafSeq, cb });
  return rafSeq;
};
global.cancelAnimationFrame = (id) => {
  rafQueue = rafQueue.filter((r) => r.id !== id);
};
function stepFrames(frames, dtMs = 1000 / 60) {
  for (let i = 0; i < frames; i += 1) {
    nowMs += dtMs;
    const queue = rafQueue;
    rafQueue = [];
    for (const r of queue) r.cb(nowMs);
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- WebAudio / media element mocks ---
class MockParam {
  constructor() { this.value = 1; }
  setValueAtTime(v) { this.value = v; }
  linearRampToValueAtTime(v) { this.value = v; }
}
class MockNode {
  constructor() { this.connectedTo = []; this.disconnected = false; }
  connect(node) { this.connectedTo.push(node); }
  disconnect() { this.disconnected = true; this.connectedTo = []; }
}
class MockGain extends MockNode {
  constructor() { super(); this.gain = new MockParam(); }
}
class MockBufferSource extends MockNode {
  constructor() { super(); this.starts = []; this.stopped = false; }
  start(at, offset) { this.starts.push([at, offset]); }
  stop() { this.stopped = true; }
}
class MockAudioContext {
  constructor() {
    this.currentTime = 0;
    this.state = "running";
    this.baseLatency = 0.01;
    this.outputLatency = 0.02;
    this.destination = new MockNode();
    this.closed = false;
  }
  createGain() { return new MockGain(); }
  createBufferSource() { return new MockBufferSource(); }
  createBuffer(channels, length, rate) {
    return {
      duration: length / rate,
      numberOfChannels: channels,
      getChannelData: () => new Float32Array(length),
      copyToChannel() {},
    };
  }
  createMediaElementSource(media) {
    const node = new MockNode();
    node.mediaElement = media;
    return node;
  }
  async decodeAudioData(data) {
    if (data && data.__failDecode) throw new Error("decode failed (OOM)");
    return {
      duration: (data && data.__duration) || 10,
      numberOfChannels: 2,
      getChannelData: () => new Float32Array(1024),
    };
  }
  async resume() { this.state = "running"; }
  async close() { this.closed = true; }
  getOutputTimestamp() { return { contextTime: this.currentTime, performanceTime: performance.now() }; }
}
class MockAudioElement {
  constructor() {
    this._listeners = {};
    this._currentTime = 0;
    this.duration = NaN;
    this.paused = true;
    this.playbackRate = 1;
    this.preservesPitch = false;
    this.muted = false;
    this.preload = "";
    this.crossOrigin = null; // like a real element: null until set
    this.crossOriginAtSrc = null; // the value crossOrigin had when src was assigned
    this.playCount = 0;
    this.pauseCount = 0;
    this.loadCount = 0;
    this.seekAssignments = [];
    this.srcValue = "";
    this.srcDuration = 7200; // a 2-hour song
    this.rejectNextPlay = false;
  }
  addEventListener(type, fn, opts) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
    if (opts && opts.signal) {
      opts.signal.addEventListener("abort", () => {
        this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
      });
    }
  }
  removeEventListener(type, fn) {
    this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
  }
  _emit(type) {
    for (const fn of [...(this._listeners[type] || [])]) fn({ type, target: this });
  }
  set src(value) {
    this.srcValue = value;
    this.crossOriginAtSrc = this.crossOrigin;
    if (value) {
      queueMicrotask(() => {
        this.duration = this.srcDuration;
        this._emit("loadedmetadata");
        this._emit("durationchange");
      });
    }
  }
  get src() { return this.srcValue; }
  removeAttribute(name) { if (name === "src") this.srcValue = ""; }
  load() {
    this.loadCount += 1;
    if (this.srcValue) {
      queueMicrotask(() => {
        this.duration = this.srcDuration;
        this._emit("loadedmetadata");
      });
    }
  }
  set currentTime(value) {
    this.seekAssignments.push(value);
    queueMicrotask(() => {
      this._currentTime = value;
      this._emit("seeked");
    });
  }
  get currentTime() { return this._currentTime; }
  play() {
    if (this.rejectNextPlay) {
      this.rejectNextPlay = false;
      return Promise.reject(new Error("play() interrupted by pause()"));
    }
    this.playCount += 1;
    this.paused = false;
    this._emit("play");
    return Promise.resolve();
  }
  pause() {
    this.pauseCount += 1;
    this.paused = true;
    this._emit("pause");
  }
  // test helper: the media clock advances (quantized updates arrive as events)
  tickMedia(seconds) {
    this._currentTime += seconds * this.playbackRate;
    this._emit("timeupdate");
  }
}

global.window = { AudioContext: MockAudioContext, Audio: MockAudioElement };
global.Audio = MockAudioElement;
global.document = { hidden: false };

function mockRenderer() {
  const draws = [];
  return {
    draws,
    setNotes() {},
    draw(t) { draws.push(t); },
    clearEffects() {},
    flashLane() {},
    resize() {},
  };
}

function makeTrack(duration = 7200) {
  return { song: { offset: 0, resolution: 192 }, notes: [], duration, visualDuration: duration };
}

function fakeStemStream(totalSeconds = 7200) {
  return {
    key: "stem-1",
    rate: 44100,
    starts: [], // sample offsets open() was called with (voice restart positions)
    open(start) {
      this.starts.push(start);
      return {
        total: Math.round(totalSeconds * 44100),
        render(count) {
          return { left: new Float32Array(count), right: new Float32Array(count) };
        },
      };
    },
  };
}

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-engine-stream-"));
  const unhandled = [];
  process.on("unhandledRejection", (err) => unhandled.push(err));
  try {
    const outfile = path.join(dir, "engine.cjs");
    await build({
      stdin: {
        contents: 'export { GameEngine } from "./src/highway/GameEngine.js";',
        resolveDir: path.resolve(__dirname, ".."),
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile,
      logLevel: "silent",
    });
    const { GameEngine } = require(outfile);

    // --- 1. loadAudioUrl: instant ready from metadata, graph wired like buffer mode ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      const pending = engine.loadAudioUrl("autochart-media://cache/?p=a.flac", { durationHint: 7200 });
      // Synchronously after the call: streaming mode on, hint covers the wait.
      assert.equal(engine.streamMode, true);
      assert.equal(engine.hasAudio, true);
      assert.equal(engine.duration, 7200, "durationHint before metadata");
      await pending;
      assert.equal(engine.duration, 7200, "metadata duration (2h) after loadedmetadata");
      assert.equal(engine.media.src, "autochart-media://cache/?p=a.flac");
      assert.equal(engine.media.crossOrigin, "anonymous", "cross-origin media loads in CORS mode");
      assert.equal(engine.media.crossOriginAtSrc, "anonymous", "crossOrigin set before src (else WebAudio outputs zeroes)");
      assert.equal(engine.media.preload, "auto");
      assert.equal(engine.media.preservesPitch, true);
      assert.ok(engine.mediaSource.connectedTo.includes(engine.gainNode), "element routed through gainNode (volume/mute)");
      assert.ok(engine.gainNode.connectedTo.includes(engine.audioCtx.destination));
      engine.dispose();
    }

    // --- 2. play + smooth interpolated clock between quantized timeupdates ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      assert.equal(engine.running, true);
      assert.equal(engine.media.playCount, 1);
      const t0 = engine.songTime;
      const samples = [];
      for (let i = 0; i < 120; i += 1) {
        stepFrames(1);
        if (i % 15 === 14) engine.media.tickMedia(0.25); // Chromium-like ~250ms updates
        samples.push(engine.songTime);
      }
      for (let i = 1; i < samples.length; i += 1) {
        const delta = samples[i] - samples[i - 1];
        assert.ok(delta >= -1e-9, `clock monotonic (delta ${delta})`);
        assert.ok(delta < 0.05, `no 250ms stair-step (delta ${delta})`);
      }
      assert.ok(Math.abs(engine.songTime - (t0 + 2)) < 0.3, `clock tracks real time (${engine.songTime} vs ${t0 + 2})`);
      // chartTimeAtPerformanceTime agrees with the drawn line
      assert.ok(Math.abs(engine.chartTimeAtPerformanceTime(performance.now()) - engine.chartTime) < 1e-6);
      engine.dispose();
    }

    // --- 3. seek while paused: instant visual scrub + element seek, no waiting ---
    {
      const engine = new GameEngine(mockRenderer());
      const renderer = engine.renderer;
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      engine.pause();
      assert.equal(engine.running, false);
      const drawsBefore = renderer.draws.length;
      engine.seek(100);
      assert.equal(engine.pausedSongTime, 100);
      assert.equal(engine.songTime, 100);
      assert.ok(renderer.draws.length > drawsBefore, "redraw on paused seek");
      assert.ok(Math.abs(renderer.draws[renderer.draws.length - 1] - 100) < 1e-9, "drawn at the seek target");
      assert.ok(engine.media.seekAssignments.some((v) => Math.abs(v - (100 - engine._sync)) < 1e-9), "element seeked to the synced target");
      await sleep(0); // let the seeked event land
      assert.ok(Math.abs(engine.songTime - 100) < 0.05, "no snap-back after seeked");
      engine.dispose();
    }

    // --- 4. seek while playing: visual clock instant, element seeks coalesced ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      await sleep(0);
      const assignmentsBefore = engine.media.seekAssignments.length;
      // a drag burst within the same ms
      for (const t of [10, 20, 30, 40, 50]) engine.seek(t);
      assert.ok(Math.abs(engine.songTime - 50) < 1e-9, "visual clock follows the drag instantly");
      assert.ok(engine.media.seekAssignments.length - assignmentsBefore <= 1, "overlapping seeks coalesced");
      await sleep(80); // trailing coalesced assignment lands
      const last = engine.media.seekAssignments[engine.media.seekAssignments.length - 1];
      assert.ok(Math.abs(last - (50 - engine._sync)) < 1e-9, `latest target wins (${last})`);
      await sleep(0);
      assert.ok(Math.abs(engine.songTime - 50) < 0.05, "clock resynced on seeked without snap-back");
      // playback carries on
      stepFrames(30);
      assert.ok(engine.songTime > 50);
      engine.dispose();
    }

    // --- 5. lead-in silence: clock runs below zero, audio starts at 0 ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      engine.seekLeadIn(-2);
      assert.equal(engine.pausedSongTime, -2);
      await engine.play();
      assert.equal(engine.running, true);
      assert.equal(engine.media.playCount, 0, "audio not started during lead-in");
      assert.ok(Math.abs(engine.songTime - -2) < 1e-9);
      stepFrames(60); // 1s
      assert.ok(engine.songTime < 0, `still in the lead-in (${engine.songTime})`);
      assert.equal(engine.media.playCount, 0);
      stepFrames(70); // past the 2s lead-in
      assert.equal(engine.media.playCount, 1, "audio started once the silence played out");
      assert.ok(engine.songTime >= -0.05, `clock crossed zero (${engine.songTime})`);
      assert.ok(engine.media.currentTime === 0 || engine.media.seekAssignments.includes(0), "element at 0 when audio starts");
      engine.dispose();
    }

    // --- 6. setSpeed: playbackRate + preservesPitch, clock re-anchored ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      stepFrames(30);
      engine.setSpeed(0.5);
      assert.equal(engine.speed, 0.5);
      assert.equal(engine.media.playbackRate, 0.5);
      assert.equal(engine.media.preservesPitch, true);
      const t0 = engine.songTime;
      stepFrames(60); // 1s at half speed
      assert.ok(Math.abs(engine.songTime - (t0 + 0.5)) < 0.05, `half-speed clock (${engine.songTime} vs ${t0 + 0.5})`);
      engine.setSpeed(1);
      assert.equal(engine.media.playbackRate, 1);
      engine.dispose();
    }

    // --- 7. live stem solo: element muted while the voice plays, clean swap back ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      stepFrames(10);
      engine.setStream(fakeStemStream());
      assert.ok(engine.voice, "stem voice started");
      assert.equal(engine.media.muted, true, "element muted under the stem");
      assert.equal(engine.running, true);
      stepFrames(10);
      assert.ok(engine.voice.nodes.length > 0 || engine.voice.next > 0, "stem chunks pumped");
      engine.setStream(null);
      assert.equal(engine.voice, null, "voice ended");
      assert.equal(engine.media.muted, false, "element unmuted back");
      assert.equal(engine.running, true, "clock carried on untouched");
      engine.dispose();
    }

    // --- 8. end of song: pause + onEnded exactly once ---
    {
      const engine = new GameEngine(mockRenderer());
      let ended = 0;
      engine.onEnded = () => { ended += 1; };
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      engine.seek(7199.5);
      stepFrames(90); // 1.5s -> past 7200
      assert.equal(ended, 1, "onEnded fired once");
      assert.equal(engine.running, false);
      assert.equal(engine.media.pauseCount >= 1, true);
      engine.dispose();
    }

    // --- 9. play() rejection (interrupted) is not unhandled ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      engine.media.rejectNextPlay = true;
      await engine.play();
      engine.pause();
      await sleep(10);
      assert.equal(engine.running, false);
      engine.dispose();
    }

    // --- 10. swap between streaming takes keeps playhead and playback ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u1", { durationHint: 7200 });
      await engine.play();
      engine.seek(100);
      stepFrames(5);
      const oldMedia = engine.media;
      await engine.swapStream("u2", { durationHint: 7200 });
      assert.equal(engine.media.src, "u2");
      assert.ok(engine.media !== oldMedia);
      assert.equal(oldMedia.src, "", "old element released (src cleared)");
      assert.ok(oldMedia.loadCount >= 1);
      assert.equal(engine.running, true, "still playing after swap");
      assert.ok(Math.abs(engine.songTime - 100) < 0.5, `playhead kept (${engine.songTime})`);
      engine.dispose();
    }

    // --- 11. switching to a decoded buffer detaches the element ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      stepFrames(5);
      const oldMedia = engine.media;
      const decoded = { duration: 10, numberOfChannels: 2, getChannelData: () => new Float32Array(1024) };
      engine.swapBuffer(decoded);
      assert.equal(engine.streamMode, false);
      assert.equal(engine.buffer, decoded);
      assert.equal(engine.media, null);
      assert.ok(oldMedia.src === "" && oldMedia.loadCount >= 1, "element detached on swap");
      assert.ok(engine.mediaSource === null || engine.mediaSource.disconnected);
      assert.equal(engine.running, true, "kept playing through the swap");
      assert.ok(engine.source, "buffer source started");
      assert.equal(engine.duration, 10);
      engine.dispose();
    }

    // --- 12. loadAudio (buffer) after streaming clears the element; dispose leaks nothing ---
    {
      const revoked = [];
      const originalRevoke = URL.revokeObjectURL?.bind(URL);
      if (originalRevoke) URL.revokeObjectURL = (u) => { revoked.push(u); };
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("blob:owned", { durationHint: 7200, ownsUrl: true });
      assert.equal(engine.media.crossOrigin, null, "blob: URLs stay same-origin (no crossOrigin)");
      assert.equal(engine.media.crossOriginAtSrc, null, "crossOrigin untouched when src is a blob: URL");
      const media = engine.media;
      await engine.loadAudio(new ArrayBuffer(8));
      assert.equal(engine.streamMode, false);
      assert.equal(engine.media, null);
      assert.ok(media.src === "");
      assert.ok(engine.buffer && engine.buffer.duration === 10, "buffer mode active");
      await engine.play();
      assert.ok(engine.source && engine.source.starts.length > 0, "buffer plays via AudioBufferSourceNode");
      engine.destroy();
      assert.equal(engine.audioCtx.closed, true);
      assert.ok(revoked.includes("blob:owned"), "owned blob URL revoked on destroy");
      if (originalRevoke) URL.revokeObjectURL = originalRevoke;
    }

    // --- 13. buffer path still behaves exactly as before (regression) ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack(10));
      await engine.loadAudio(new ArrayBuffer(8));
      assert.equal(engine.streamMode, false);
      assert.equal(engine.duration, 10);
      await engine.play();
      assert.equal(engine.running, true);
      assert.ok(engine.source, "AudioBufferSourceNode started");
      engine.seek(5);
      assert.ok(Math.abs(engine.songTime - 5) < 0.2, `buffer seek (${engine.songTime})`);
      engine.pause();
      assert.equal(engine.pausedSongTime > 4.5, true);
      engine.stop();
      assert.equal(engine.pausedSongTime, 0);
      engine.reset();
      engine.dispose();
    }

    // --- 14. stale timeupdate during a coalesced/in-flight seek does not snap the clock back ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      stepFrames(10);
      engine.seek(100);
      engine.seek(110); // same ms: collapses into one pending seek + timer
      assert.ok(engine._mediaSeekPending != null || engine._mediaSeekTimer, "seek in flight");
      // a stale timeupdate from before the seek (element still at the old position)
      engine.media._currentTime = 5;
      engine.media._emit("timeupdate");
      assert.ok(engine.songTime > 109, `no snap-back on stale timeupdate (${engine.songTime})`);
      // same while the element reports itself seeking
      engine.media.seeking = true;
      engine.media._emit("timeupdate");
      assert.ok(engine.songTime > 109, `no snap-back while media.seeking (${engine.songTime})`);
      engine.media.seeking = false;
      await sleep(80); // the coalesced seek lands
      engine.media._emit("timeupdate");
      assert.ok(Math.abs(engine.songTime - 110) < 0.05, `clock at the seek target (${engine.songTime})`);
      engine.dispose();
    }

    // --- 15. durationchange/loadedmetadata during lead-in does not snap the clock to 0 ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      engine.seekLeadIn(-2);
      await engine.play();
      stepFrames(30); // 0.5s into the 2s lead-in
      assert.ok(engine.songTime < -1, `in the lead-in (${engine.songTime})`);
      engine.media._emit("durationchange");
      engine.media._emit("loadedmetadata");
      assert.ok(engine.songTime < -1, `lead-in clock not snapped to 0 (${engine.songTime})`);
      stepFrames(100); // past the 2s lead-in
      assert.equal(engine.media.playCount, 1, "audio started once the silence played out");
      engine.dispose();
    }

    // --- 16. paused rapid scrubbing coalesces element seeks; play() flushes to the latest target ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      engine.pause();
      const before = engine.media.seekAssignments.length;
      for (let i = 1; i <= 10; i += 1) engine.seek(i * 10); // 10..100 within the same ms
      const added = engine.media.seekAssignments.length - before;
      assert.ok(added <= 1, `10 rapid paused seeks made ${added} immediate currentTime assignments (coalesced)`);
      assert.ok(Math.abs((engine._mediaSeekPending ?? NaN) - (100 - engine._sync)) < 1e-9, "latest target pending");
      assert.equal(engine.pausedSongTime, 100);
      await engine.play();
      const last = engine.media.seekAssignments[engine.media.seekAssignments.length - 1];
      assert.ok(Math.abs(last - (100 - engine._sync)) < 1e-9, `play() flushed to the latest target (${last})`);
      assert.equal(engine.running, true);
      assert.ok(engine.media.playCount >= 2, "element playing after play()");
      engine.dispose();
    }

    // --- 17. seeking while playing with a live stem solo restarts the voice at the new position ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      await engine.play();
      const stem = fakeStemStream();
      engine.setStream(stem);
      stepFrames(30); // ~0.5s in
      assert.ok(engine.voice, "stem voice running");
      const startsBefore = stem.starts.length;
      engine.seek(200);
      assert.ok(stem.starts.length > startsBefore, "voice restarted on seek");
      const lastStart = stem.starts[stem.starts.length - 1];
      const expected = Math.round((200 - engine._sync) * stem.rate);
      assert.ok(Math.abs(lastStart - expected) < stem.rate, `voice restarted at the seek position (${lastStart} vs ${expected})`);
      assert.ok(engine.voice, "voice active after the seek");
      assert.equal(engine.media.muted, true, "element still muted under the stem");
      assert.ok(Math.abs(engine.songTime - 200) < 0.05, `clock at the seek target (${engine.songTime})`);
      engine.dispose();
    }

    // --- 18. seeking to t >= 0 during a running lead-in clears it and starts the element ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      engine.seekLeadIn(-2);
      await engine.play();
      assert.equal(engine._streamPendingStart, true);
      assert.equal(engine.media.playCount, 0, "silent during the lead-in");
      stepFrames(10);
      engine.seek(5);
      assert.equal(engine._streamPendingStart, false, "lead-in cleared by the seek");
      assert.equal(engine.media.playCount, 1, "element started playing");
      const last = engine.media.seekAssignments[engine.media.seekAssignments.length - 1];
      assert.ok(Math.abs(last - (5 - engine._sync)) < 1e-9, `element seeked to the target (${last})`);
      assert.ok(Math.abs(engine.songTime - 5) < 0.05, `clock at the target (${engine.songTime})`);
      stepFrames(30);
      assert.ok(engine.songTime > 5, "playback carries on");
      engine.dispose();
    }

    // --- 19. lead-in with a live stem solo: the voice waits for the silence to end ---
    {
      const engine = new GameEngine(mockRenderer());
      engine.setTrack(makeTrack());
      await engine.loadAudioUrl("u", { durationHint: 7200 });
      const stem = fakeStemStream();
      engine.setStream(stem); // not running yet: just arms the solo
      engine.seekLeadIn(-2);
      await engine.play();
      assert.equal(engine._streamPendingStart, true);
      assert.equal(engine.voice, null, "no stem voice at the start of the lead-in");
      assert.equal(stem.starts.length, 0, "stem not opened during the lead-in");
      assert.equal(engine.media.muted, false, "element not muted before the voice starts");
      stepFrames(60); // 1s: still inside the 2s lead-in
      assert.equal(engine.voice, null, "still no stem voice mid lead-in");
      assert.equal(stem.starts.length, 0);
      assert.equal(engine.media.playCount, 0, "element still silent");
      stepFrames(70); // past the lead-in
      assert.equal(engine.media.playCount, 1, "element started at the song's start");
      assert.ok(engine.voice, "stem voice started when the lead-in finished");
      assert.ok(stem.starts.length >= 1, "stem opened at the song's start");
      assert.equal(stem.starts[stem.starts.length - 1], 0, "stem starts at media position 0");
      assert.equal(engine.media.muted, true, "element muted under the stem");
      engine.dispose();
    }

    // --- 20. aborting an in-flight loadAudioUrl rejects promptly and clears its timeout ---
    {
      const bigTimers = new Set(); // track the long metadata timeout specifically
      const origSet = global.setTimeout;
      const origClear = global.clearTimeout;
      global.setTimeout = (fn, ms, ...rest) => {
        const t = origSet.call(global, fn, ms, ...rest);
        if (typeof ms === "number" && ms >= 30000) bigTimers.add(t);
        return t;
      };
      global.clearTimeout = (t) => { bigTimers.delete(t); return origClear.call(global, t); };
      try {
        // dispose() while the metadata is still loading
        const engine = new GameEngine(mockRenderer());
        engine.setTrack(makeTrack());
        const pending = engine.loadAudioUrl("u1", { durationHint: 7200, timeoutMs: 60000 });
        const startedAt = Date.now();
        engine.dispose();
        await assert.rejects(pending, /cancelled/);
        assert.ok(Date.now() - startedAt < 1000, "rejected promptly, not after the 60s timeout");
        await sleep(0);
        assert.equal(bigTimers.size, 0, "the metadata timeout was cleared on abort");

        // a second loadAudioUrl aborts the first the same way
        const engine2 = new GameEngine(mockRenderer());
        engine2.setTrack(makeTrack());
        const first = engine2.loadAudioUrl("u1", { durationHint: 7200, timeoutMs: 60000 });
        const second = engine2.loadAudioUrl("u2", { durationHint: 7200 });
        await assert.rejects(first, /cancelled/);
        await second;
        assert.equal(engine2.media.src, "u2", "the second load won");
        engine2.dispose();
        await sleep(0);
        assert.equal(bigTimers.size, 0, "no dangling timeouts left behind");
      } finally {
        global.setTimeout = origSet;
        global.clearTimeout = origClear;
      }
    }

    await sleep(120); // let any stray timers/rejections surface
    assert.deepEqual(unhandled, [], "no unhandled promise rejections");

    console.log("game engine streaming: ready/seek/clock/lead-in/speed/stem-swap/dispose contract passed");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
