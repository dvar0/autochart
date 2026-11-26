#!/usr/bin/env node
// Geometry and transport regressions; run with node scripts/test-highway.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { build } = require('esbuild');

function recordingCanvas(width = 900, height = 600) {
  let points = [];
  const fills = [];
  const strokes = [];
  const images = [];
  const ctx = new Proxy({
    fills, strokes, images,
    beginPath() { points = []; },
    moveTo(x, y) { points.push([x, y]); },
    lineTo(x, y) { points.push([x, y]); },
    fill() { fills.push({ points: [...points], color: this.fillStyle }); },
    stroke() { strokes.push([...points]); },
    drawImage(image) { images.push(image); },
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
  }, { get(target, key) { return key in target ? target[key] : () => {}; } });
  return { width, height, getContext: () => ctx, getBoundingClientRect: () => ({ width, height }) };
}

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'autochart-highway-'));
  try {
    const outfile = path.join(dir, 'highway.cjs');
    await build({ stdin: { contents: 'export { HighwayRenderer } from "./src/highway/HighwayRenderer.js"; export { GameEngine } from "./src/highway/GameEngine.js"; export { FramePacer } from "./src/highway/framePacer.js"; export { computeLaneRect } from "./src/highway/sharedGLSurface.js";', resolveDir: path.resolve(__dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent' });
    const { HighwayRenderer, GameEngine, FramePacer, computeLaneRect } = require(outfile);
    global.window = { devicePixelRatio: 3 };
    global.document = { createElement: () => recordingCanvas() };
    global.requestAnimationFrame = () => 1;
    global.cancelAnimationFrame = () => {};
    const canvas = recordingCanvas();
    const r = new HighwayRenderer(canvas, { hitEffects: false });
    const ctx = canvas.getContext('2d');
    const note = { time: 1, endTime: 6, sustain: 960, frets: [0, 4] };

    // Fresh streamed notes have no hit state. A long tail must survive even
    // when its head is many visible windows behind the playhead.
    r.setNotes([note]);
    for (const time of [0.5, 1, 3, 5.999]) {
      assert.equal(r._collectVisibleNotes(time), 1);
      ctx.fills.length = 0;
      r._drawSustain(note, r.proj.depthForTime(note.time, time), time);
      assert.equal(ctx.fills.length, 6, 'both chord tails remain visible without extra moving polygons');
      for (const fill of ctx.fills) {
        assert.equal(fill.points.length, 4);
        for (const [x, y] of fill.points) {
          assert.ok(Number.isFinite(x) && Number.isFinite(y));
          assert.ok(y <= r.proj.strikeY + 1e-8, 'tail leaked behind strike line');
        }
      }
      if (time > 1.001) assert.deepEqual([...r._sustainLanes], [0, 4]);
    }
    assert.equal(r._collectVisibleNotes(6), 0, 'finished sustain must disappear');
    ctx.fills.length = 0;
    r._drawSustain(note, -1, 6);
    assert.equal(ctx.fills.length, 0);

    // Shimmer is a continuous strand, reproducible on pause/seek and contained
    // above the strike line. Reduced motion retains the plain sustain.
    ctx.strokes.length = 0;
    r._drawSustain(note, -1, 3);
    const strands = ctx.strokes.slice();
    assert.equal(strands.length, 4, 'held chord needs two strands per lane');
    for (const points of strands) {
      assert.ok(points.length > 16, 'shimmer should be continuous');
      for (const [x, y] of points) assert.ok(Number.isFinite(x) && y <= r.proj.strikeY + 1e-8);
    }
    ctx.strokes.length = 0;
    r._drawSustain(note, -1, 3);
    assert.deepEqual(ctx.strokes, strands, 'paused shimmer must not move');
    ctx.strokes.length = 0;
    r._drawSustain(note, -1, 3.1);
    assert.notDeepEqual(ctx.strokes, strands, 'playing shimmer must move');
    r.setReduceMotion(true);
    ctx.strokes.length = 0;
    r._drawSustain(note, -1, 3);
    assert.equal(ctx.strokes.length, 0, 'reduced motion must disable shimmer');
    r.setReduceMotion(false);

    // Open tails previously traced only two points (zero fill area).
    const open = { ...note, open: true, frets: [] };
    ctx.fills.length = 0;
    r._drawSustain(open, -1, 3);
    const polygon = ctx.fills[0].points;
    assert.equal(polygon.length, 4);
    const twiceArea = polygon.reduce((sum, [x, y], i) => {
      const [nx, ny] = polygon[(i + 1) % polygon.length];
      return sum + x * ny - nx * y;
    }, 0);
    assert.ok(Math.abs(twiceArea) > 100, 'open tail has no visible area');

    // Stale hit flags after a backward seek cannot hide an upcoming head.
    r.setNotes([{ ...note, result: 'perfect', visualHeld: true }]);
    ctx.images.length = 0;
    r._drawHead(r.notes[0], 0.3, 0.5);
    assert.equal(ctx.images.length, 2, 'upcoming chord heads were hidden by stale state');
    r._drawHead(r.notes[0], 0, 1.001);
    assert.equal(ctx.images.length, 2, 'head persisted after crossing the strike line');

    // Reapplying a streaming track at the same dimensions must preserve caches
    // and the backing store, while a real perspective change invalidates them.
    r.draw(3);
    const back = r._backLayer;
    const proj = r.proj;
    assert.equal(canvas.width, 1800, 'DPR must be capped at 2');
    r.resize();
    assert.equal(r._backLayer, back);
    assert.equal(r.proj, proj);
    r.setPerspective(2.5);
    assert.notEqual(r.proj, proj);
    assert.equal(r._backLayer, null);
    const drawSustain = r._drawSustain.bind(r);
    r._drawSustain = (...args) => { ctx.images.push('sustain'); drawSustain(...args); };
    ctx.images.length = 0;
    r.draw(3);
    assert.ok(ctx.images.indexOf(r._strikeLayer) < ctx.images.indexOf('sustain'), 'strike plate obscures sustain tails');
    assert.ok(ctx.images.indexOf('sustain') < ctx.images.indexOf(r._buttonSprites.get('0|lit').canvas), 'tails overlap fret buttons');

    // Star rotation follows song time, including pause, backward seek and
    // reduced motion. Repeated frames must reuse the same sprite surfaces.
    const starRenderer = new HighwayRenderer(recordingCanvas(), { hitEffects: false });
    for (const kind of ['strum', 'hopo', 'tap']) {
      const star = { time: 100, endTime: 100, frets: [0], kind, star: true };
      starRenderer._drawHead(star, 0.2, 1);
      const sprite = [...starRenderer._gemSprites.values()].at(-1);
      const spriteCtx = sprite.getContext('2d');
      const snapshot = () => spriteCtx.fills.map(({ points, color }) => ({
        points, color: typeof color === 'string' ? color : 'gradient',
      }));
      const first = snapshot();
      starRenderer._drawHead(star, 0.2, 1);
      assert.deepEqual(snapshot(), first, 'paused star must reuse its frame');
      spriteCtx.fills.length = 0;
      starRenderer._drawHead(star, 0.2, 2);
      assert.notDeepEqual(snapshot(), first, 'star must rotate during playback');
      spriteCtx.fills.length = 0;
      starRenderer._drawHead(star, 0.2, 1);
      assert.deepEqual(snapshot(), first, 'seek must restore the earlier orientation');
      starRenderer.setReduceMotion(true);
      starRenderer._drawHead(star, 0.2, 1);
      spriteCtx.fills.length = 0;
      starRenderer._drawHead(star, 0.2, 2);
      assert.equal(spriteCtx.fills.length, 0, 'reduced motion must freeze star rotation');
      starRenderer.setReduceMotion(false);
      for (let frame = 0; frame < 60; frame++) starRenderer._drawHead(star, 0.2, frame / 60);
      assert.equal([...starRenderer._gemSprites.values()].at(-1), sprite, 'rotation must reuse its canvas');
    }
    assert.equal(starRenderer._gemSprites.size, 3, 'rotation must not accumulate sprite frames');

    const flashes = [];
    let cleared = 0;
    const transportRenderer = { setNotes() {}, draw() {}, flashLane: (lane) => flashes.push(lane), clearEffects: () => cleared++ };
    const engine = new GameEngine(transportRenderer);
    const track = { song: {}, duration: 12, notes: [note, { time: 7, endTime: 7, sustain: 0, frets: [2] }] };
    engine.setTrack(track);
    engine.seek(3);
    assert.equal(engine.notes[0].visualHeld, true);
    engine._advanceVisualNotes(3.1);
    assert.equal(flashes.length, 0, 'seeking into a sustain must not replay hits');
    engine._advanceVisualNotes(7);
    assert.deepEqual(flashes, [2]);
    engine._advanceVisualNotes(7.1);
    assert.deepEqual(flashes, [2], 'crossing feedback fired twice');
    engine.seek(0);
    engine._advanceVisualNotes(1);
    assert.deepEqual(flashes, [2, 0, 4], 'backward seek must rearm hits');
    assert.ok(cleared >= 2, 'seeks must clear old decorative effects');

    // A newly committed sustain is already active at the current playhead.
    engine.seek(3);
    const before = cleared;
    engine.setTrack({ ...track, notes: [{ ...note, endTime: 8 }, track.notes[1]] });
    assert.equal(engine.songTime, 3);
    assert.equal(engine.notes[0].visualHeld, true);
    assert.equal(cleared, before, 'stream updates must preserve live feedback');

    // Audio source starts 100ms ahead: play/resume/seek must hold position,
    // including nonzero audio latency and a chart-to-audio timeline offset.
    engine.audioCtx = {
      currentTime: 10, state: 'running', baseLatency: 0.02, outputLatency: 0.03,
      createBufferSource: () => ({ connect() {}, start() {}, stop() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() {} }),
    };
    engine.buffer = { duration: 12 };
    engine.setChartTimeOffset(-2);
    engine.seek(3);
    await engine.play();
    assert.ok(Math.abs(engine.songTime - 3) < 1e-8);
    engine.audioCtx.currentTime = 10.05;
    engine._updateClock();
    assert.equal(engine._clockOffset, null);
    assert.ok(Math.abs(engine.songTime - 3) < 1e-8);
    assert.ok(Math.abs(engine.chartTime - 5) < 1e-8);
    engine.audioCtx.currentTime = 10.15;
    assert.ok(Math.abs(engine.songTime - 3.05) < 1e-8);
    engine.pause();
    const paused = engine.songTime;
    await engine.play();
    assert.ok(Math.abs(engine.songTime - paused) < 1e-8, 'resume rewound clock');
    engine.seek(5);
    assert.ok(Math.abs(engine.songTime - 5) < 1e-8, 'running seek rewound clock');

    // Natural completion must notify the UI after stopping. Otherwise its
    // Pause button keeps invoking a no-op, even after seeking or changing takes.
    let ended = 0;
    engine.onEnded = () => {
      ended++;
      assert.equal(engine.running, false);
      assert.equal(engine.source, null);
      assert.equal(engine.rafId, null);
    };
    engine.audioCtx.currentTime += 20;
    engine._tick();
    assert.equal(ended, 1, 'natural completion must notify the preview');
    engine._tick();
    assert.equal(ended, 1, 'completion must fire only once');
    engine.setTrack({ ...track, notes: [track.notes[1]] });
    engine.seek(3);
    await engine.play();
    assert.equal(engine.running, true, 'seek and play must work after completion and a take change');
    assert.ok(Math.abs(engine.songTime - 3) < 1e-8);
    engine.pause();
    assert.equal(ended, 1, 'manual pause must not report completion');
    engine.seek(engine.duration);
    await engine.play();
    assert.ok(Math.abs(engine.songTime) < 1e-8, 'Play at the end must replay from the beginning');
    engine.stop();
    assert.equal(ended, 1, 'manual stop must not report completion');

    // A suspended sink waking reports a latency that swings by 200ms for several
    // seconds while the audio stays steady (shape recorded from a real sink). The
    // highway must keep its speed at any refresh rate, then still follow a real
    // output change.
    const wakingLatency = (t) => t < 4 ? 0.011 + t * 0.052 : t < 5.5 ? 0.22 - (t - 4) * 0.09 : 0.085 - Math.min(1, (t - 5.5) / 4) * 0.058;
    const realNow = performance.now;
    try {
      for (const hz of [60, 240]) {
        let now = 1000;
        performance.now = () => now;
        const clock = new GameEngine(transportRenderer);
        clock.audioCtx = {
          currentTime: 50, state: 'running', baseLatency: 0.01, outputLatency: wakingLatency(0),
          createBufferSource: () => ({ connect() {}, start() {}, stop() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() {} }),
        };
        clock.buffer = { duration: 200 };
        clock.setTrack({ song: {}, duration: 200, notes: [] });
        await clock.play();
        const frame = 1000 / hz;
        const startedAt = clock.startCtxTime;
        const advance = () => {
          now += frame;
          // currentTime moves in audio-callback chunks, not smoothly.
          clock.audioCtx.currentTime = Math.floor((50 + (now - 1000) / 1000) * 100) / 100;
        };
        while (clock.audioCtx.currentTime < startedAt + 0.05) { advance(); clock._updateClock(); }
        const wakeStart = now;
        let previous = clock.songTime;
        let worstStep = 0;
        let windowStart = previous;
        let windowAt = now;
        let worstLean = 0;
        while (now - wakeStart < 12000) {
          advance();
          clock.audioCtx.outputLatency = wakingLatency((now - wakeStart) / 1000);
          clock._updateClock();
          const current = clock.songTime;
          worstStep = Math.max(worstStep, Math.abs((current - previous) * 1000 - frame));
          previous = current;
          if (now - windowAt >= 250) {
            worstLean = Math.max(worstLean, Math.abs((current - windowStart) / ((now - windowAt) / 1000) - 1));
            windowStart = current;
            windowAt = now;
          }
        }
        assert.ok(worstStep < 2, `${hz}Hz: waking sink jumped the highway by ${worstStep.toFixed(1)}ms in one frame`);
        assert.ok(worstLean <= 0.025, `${hz}Hz: waking sink changed highway speed by ${(worstLean * 100).toFixed(1)}%`);

        // Settled: it ends up on the steady latency, not on the swing.
        while (now - wakeStart < 20000) { advance(); clock._updateClock(); }
        assert.ok(Math.abs(clock._latency - (0.01 + wakingLatency(20))) < 0.002, `${hz}Hz: settles on the steady latency`);
        assert.ok(Math.abs(clock.songTime - clock._rawSongTime()) < 0.015, `${hz}Hz: stays with the audio clock`);

        // A real device change holds still, so it is taken as soon as it is steady.
        clock.audioCtx.outputLatency = 0.2;
        const switchedAt = now;
        while (now - switchedAt < 1200) { advance(); clock._updateClock(); }
        assert.ok(Math.abs(clock._latency - 0.21) < 1e-9, `${hz}Hz: follows a real output change`);
        assert.ok(Math.abs(clock.songTime - clock._rawSongTime()) < 0.015, `${hz}Hz: highway moves with the output change`);
        clock.stop();
      }
    } finally {
      delete performance.now;
      if (performance.now !== realNow) performance.now = realNow;
    }
    // Frame pacing: fed rAF timestamps, it draws every frame unless a fast display keeps missing them.
    {
      let seed = 7;
      const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      const run = (pacer, hz, ms, missRate, start = 0) => {
        const vsync = 1000 / hz;
        let ts = start;
        const out = [];
        while (ts - start < ms) {
          ts += vsync * (rand() < missRate ? 2 : 1) + (rand() - 0.5) * 0.2;
          out.push({ ts, draw: pacer.frame(ts), half: pacer.half, probing: pacer.probing });
        }
        return out;
      };
      const vsync240 = 1000 / 240;

      // 240 Hz, no misses: every frame drawn.
      let p = new FramePacer();
      let f = run(p, 240, 10000, 0);
      assert.ok(f.every((x) => x.draw), '240 Hz clean: every frame drawn');
      assert.equal(p.engaged, 0, '240 Hz clean: never halves');
      assert.ok(Math.abs(p.interval - vsync240) < 0.2, `240 Hz clean: refresh read as ${p.interval}`);

      // 240 Hz with 17% misses: halves within about a second, draws at a steady half rate, probes fail.
      p = new FramePacer();
      f = run(p, 240, 20000, 0.17);
      const firstHalf = f.findIndex((x) => x.half);
      assert.ok(firstHalf >= 0 && f[firstHalf].ts < 1600, `240 Hz misses: halves after ${f[firstHalf]?.ts}ms`);
      assert.ok(Math.abs(p.interval - vsync240) < 0.2, `240 Hz misses: refresh still read as 240 Hz (${p.interval})`);
      const halfDraws = f.filter((x, i) => i > firstHalf && x.half && x.draw);
      for (let i = 1; i < halfDraws.length; i++) {
        const gap = halfDraws[i].ts - halfDraws[i - 1].ts;
        assert.ok(gap >= 1.75 * vsync240 - 0.3, `half rate: draws ${gap.toFixed(2)}ms apart`);
      }
      const after = f.filter((x) => x.ts > 2000);
      const fullFrames = after.filter((x) => !x.half).length;
      assert.ok(fullFrames / after.length < 0.05, `240 Hz misses: probes stay short (${fullFrames}/${after.length} full-rate frames)`);
      assert.ok(p.half, '240 Hz misses: still halved after failed probes');
      assert.ok(p.state.probeStep >= 2, 'failed probes back off');
      const drawn = after.filter((x) => x.draw).length / ((after.at(-1).ts - after[0].ts) / 1000);
      assert.ok(drawn > 100 && drawn < 130, `240 Hz misses: ${drawn.toFixed(0)} draws a second`);

      // A late vsync while halved draws at once, no 3-vsync gap.
      p = new FramePacer();
      run(p, 240, 3000, 0.17);
      assert.ok(p.half);
      let t = 100000;
      p.restart();
      assert.equal(p.frame(t), true, 'first frame after a restart draws');
      assert.equal(p.frame(t += vsync240), false, 'halved: the next vsync is skipped');
      assert.equal(p.frame(t += 2 * vsync240), true, 'halved: a late vsync draws');

      // 60 Hz with misses never halves.
      p = new FramePacer();
      f = run(p, 60, 20000, 0.3);
      assert.ok(f.every((x) => x.draw), '60 Hz: every frame drawn');
      assert.equal(p.engaged, 0, '60 Hz: never halves');
      p = new FramePacer();
      f = run(p, 100, 10000, 0.3);
      assert.equal(p.engaged, 0, '100 Hz: never halves');

      // Load drops: the probe after 5 s finds clean frames and stays at full rate.
      p = new FramePacer();
      f = run(p, 240, 3000, 0.17);
      assert.ok(p.half, 'recovery: halved under load');
      const end = f.at(-1).ts;
      f = run(p, 240, 12000, 0, end);
      assert.ok(!p.half && !p.probing, 'recovery: back to full rate');
      const back = f.findIndex((x) => !x.half);
      assert.ok(f[back].ts - end < 6000, `recovery: probed after ${(f[back].ts - end).toFixed(0)}ms`);
      assert.ok(f.slice(back).every((x) => x.draw), 'recovery: every frame drawn after the probe');

      // A seek while halved: draws right away, keeps the half rate and the refresh, ignores the seek's hiccup.
      p = new FramePacer();
      f = run(p, 240, 3000, 0.17);
      assert.ok(p.half);
      const interval = p.interval;
      const engaged = p.engaged;
      t = f.at(-1).ts + 40;
      p.restart();
      assert.equal(p.frame(t), true, 'seek: first frame draws');
      assert.equal(p.frame(t += 30), true, 'seek: a long hiccup frame still draws');
      assert.equal(p.frame(t += vsync240), false, 'seek: half rate kept');
      assert.ok(p.half && Math.abs(p.interval - interval) < 0.2 && p.engaged === engaged, 'seek: state kept');

      // Full rate on a fast display: one big hitch is not enough, two in a second halve.
      p = new FramePacer();
      t = 0;
      for (let i = 0; i < 300; i++) p.frame(t += vsync240);
      p.frame(t += 4 * vsync240);
      for (let i = 0; i < 20; i++) p.frame(t += vsync240);
      assert.ok(!p.half, 'one hitch: stays at full rate');
      p.frame(t += 4 * vsync240);
      assert.ok(p.half, 'two hitches in a second: halves');

      // GameEngine: onFrame runs every frame, the renderer only on drawn ones.
      const draws = [];
      const engine = new GameEngine({ draw: (time) => draws.push(time), flashLane() {}, clearEffects() {} });
      let frames = 0;
      engine.onFrame = () => { frames += 1; };
      engine.running = true;
      engine._updateClock = () => {};
      engine.pacer = new FramePacer();
      run(engine.pacer, 240, 3000, 0.17);
      engine.pacer.restart();
      t = 50000;
      for (let i = 0; i < 40; i++) engine._tick(t += vsync240);
      engine.running = false;
      assert.equal(frames, 40, 'engine: onFrame every frame');
      assert.ok(draws.length >= 19 && draws.length <= 21, `engine: ${draws.length} draws of 40 frames at half rate`);
    }

    // Shared WebGL surface lane-rect math: bottom-left GL origin and
    // HighwayCore-compatible device sizing across side, grid and fractional DPR.
    {
      const canvasRect = { left: 100, top: 50, width: 900, height: 600 };
      const topLeft = computeLaneRect(canvasRect, { left: 100, top: 50, width: 450, height: 300 }, 1200, 2);
      assert.deepEqual(topLeft, { x: 0, y: 600, width: 900, height: 600, cssWidth: 450, cssHeight: 300 });

      const bottomRight = computeLaneRect(canvasRect, { left: 551, top: 351, width: 449, height: 299 }, 1200, 2);
      assert.deepEqual(bottomRight, { x: 902, y: 0, width: 898, height: 598, cssWidth: 449, cssHeight: 299 });

      // Fractional DPR matches Math.round(Math.round(size) * dpr) from HighwayCore.resize.
      const fracCanvas = { left: 237.25, top: 263.38, width: 989.5, height: 361.4 };
      const fracBackingH = Math.round(Math.round(fracCanvas.height) * 0.8);
      const fracSlot0 = computeLaneRect(fracCanvas, { left: 237.25, top: 263.38, width: 329.82, height: 361.4 }, fracBackingH, 0.8);
      assert.deepEqual(fracSlot0, { x: 0, y: 0, width: 264, height: 289, cssWidth: 330, cssHeight: 361 });
      const fracSlot1 = computeLaneRect(fracCanvas, { left: 568.07, top: 263.38, width: 328.84, height: 361.4 }, fracBackingH, 0.8);
      assert.equal(fracSlot1.width, Math.round(Math.round(328.84) * 0.8));
      assert.equal(fracSlot1.height, fracBackingH);
      assert.equal(fracSlot1.y, 0);
      assert.ok(fracSlot1.x >= fracSlot0.x + fracSlot0.width, 'adjacent lanes do not overlap');

      const tiny = computeLaneRect(canvasRect, { left: 100, top: 50, width: 0, height: 0 }, 600, 1);
      assert.equal(tiny.cssWidth, 1);
      assert.equal(tiny.cssHeight, 1);
      assert.equal(tiny.width, 1);
      assert.equal(tiny.height, 1);
    }

    console.log('Highway geometry, streaming, cache, and playback regressions passed');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
