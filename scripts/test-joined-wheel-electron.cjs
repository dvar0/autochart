// Real React + CSS + wheel event regressions for joined compare wheel seeking.
// Run with: electron scripts/test-joined-wheel-electron.cjs (or npm run test:joined-wheel)
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const { build } = require("esbuild");
const viteWorkers = require("./esbuild-vite-workers.cjs");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.on("window-all-closed", () => {});
const tempRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), "autochart-joined-wheel-"));
app.setPath("userData", path.join(tempRoot, "user-data"));

const close = (actual, expected, message, epsilon = 1e-4) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected}, got ${actual}`);
};

async function main() {
  let win;
  try {
    const bundle = await build({
      stdin: {
        contents: String.raw`
          import React, { useRef, useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import HighwayPreview from './src/highway/HighwayPreview.jsx';
          import JoinedHighwayCompare from './src/highway/JoinedHighwayCompare.jsx';
          import { highwayClassic, toggleHighwayClassic } from './src/highway/HighwaySettingsMenu.jsx';
          import { webglHighwaySupported } from './src/highway/HighwayRendererGL.js';
          import { parseChart } from './src/lib/chart/parseChart.js';
          import { buildPlayableTrack } from './src/lib/chart/tempoMap.js';
          import { buildVocalTrack } from './src/lib/chart/vocals.js';

          function makeAudio(seconds = 8) {
            const samples = Math.round(seconds * 44100);
            const audioBuffer = new ArrayBuffer(44 + samples * 2);
            const wav = new DataView(audioBuffer);
            const word = (at, value) => [...value].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
            word(0, 'RIFF'); wav.setUint32(4, 36 + samples * 2, true);
            word(8, 'WAVE'); word(12, 'fmt '); wav.setUint32(16, 16, true);
            wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
            wav.setUint32(24, 44100, true); wav.setUint32(28, 88200, true);
            wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
            word(36, 'data'); wav.setUint32(40, samples * 2, true);
            return audioBuffer;
          }

          function makeGuitarTrack({ bpm = 120, offset = 0, noteTicks = [] }) {
            const lines = [
              '[Song]',
              '{',
              '  Name = "Wheel Test"',
              '  Resolution = 192',
              '  Offset = ' + offset,
              '}',
              '[SyncTrack]',
              '{',
              '  0 = B ' + Math.round(bpm * 1000),
              '}',
              '[ExpertSingle]',
              '{',
              ...noteTicks.map((tick) => '  ' + tick + ' = N 0 0'),
              '}',
            ];
            return buildPlayableTrack(parseChart(lines.join('\n')), 'expert');
          }

          function makeVocalTrack({ bpm = 120, offset = 0 }) {
            return buildVocalTrack({
              format: 1,
              source: 'notes.chart',
              resolution: 192,
              offset,
              sync: { bpms: [{ tick: 0, bpm }], timeSignatures: [] },
              lines: [{
                id: 'lead',
                notes: [[0, 192, 60, 'la'], [384, 192, 64, 'da']],
                percussion: [],
                phrases: [],
                star: [],
              }],
            });
          }

          const notes = [0, 192, 384, 576, 768, 960, 1152, 1344, 1536, 1728, 1920, 2112, 2304, 2496, 2688, 2880, 3072];
          const baseTrack = makeGuitarTrack({ bpm: 120, offset: 0.4, noteTicks: notes });
          const otherTrack = makeGuitarTrack({ bpm: 120, offset: 0.15, noteTicks: notes });
          const vocalTrack = makeVocalTrack({ bpm: 60, offset: 0 });
          const vocalOnlyA = makeVocalTrack({ bpm: 120, offset: 0 });
          const vocalOnlyB = makeVocalTrack({ bpm: 120, offset: 0 });
          const mainCharts = [
            { id: 'vocal', name: 'Vocals', badge: '1', track: vocalTrack, compareOffset: 0.5 },
            { id: 'base', name: 'Base', badge: '2', track: baseTrack, compareOffset: 1 },
            { id: 'shifted', name: 'Shifted', badge: '3', track: otherTrack, compareOffset: 0.25 },
          ];
          const vocalCharts = [
            { id: 'vocal-a', name: 'Vocal A', badge: '1', track: vocalOnlyA, compareOffset: 0.75 },
            { id: 'vocal-b', name: 'Vocal B', badge: '2', track: vocalOnlyB, compareOffset: 0.25 },
          ];
          const overlayControls = (
            <div className="stage-overlay">
              <div className="stage-overlay-actions">
                <button id="joined-test-control" type="button">Control</button>
              </div>
            </div>
          );

          window.testData = { baseTrack, mainCharts, vocalCharts };
          window.progressEvents = [];
          window.playingEvents = [];
          window.lastProgress = null;
          window.joinedPlaying = null;
          window.singlePlaying = null;

          function Shell({ children }) {
            return (
              <div className="ac-app" data-theme="dark" style={{ width: '100vw', height: '100vh', padding: 16, display: 'flex', minHeight: 0 }}>
                <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  {children}
                </div>
              </div>
            );
          }

          function JoinedHost({ config }) {
            const ref = useRef(null);
            const [playing, setPlaying] = useState(false);
            const [progress, setProgress] = useState({ time: 0, duration: 0 });
            window.joinedRef = ref;
            window.joinedOutput = { playing, progress };
            return (
              <>
                <output id="joined-playing" style={{ display: 'none' }}>{String(playing)}</output>
                <output id="joined-time" style={{ display: 'none' }}>{String(progress.time)}</output>
                <JoinedHighwayCompare
                  ref={ref}
                  {...config}
                  onProgress={(time, duration) => {
                    setProgress({ time, duration });
                    window.lastProgress = { time, duration };
                    window.progressEvents.push({ time, duration });
                  }}
                  onPlayingChange={(next) => {
                    setPlaying(next);
                    window.joinedPlaying = next;
                    window.playingEvents.push(next);
                  }}
                />
              </>
            );
          }

          function SingleHost({ config }) {
            const ref = useRef(null);
            const [playing, setPlaying] = useState(false);
            const [progress, setProgress] = useState({ time: 0, duration: 0 });
            window.singleRef = ref;
            return (
              <>
                <output id="single-playing" style={{ display: 'none' }}>{String(playing)}</output>
                <output id="single-time" style={{ display: 'none' }}>{String(progress.time)}</output>
                <HighwayPreview
                  ref={ref}
                  {...config}
                  onProgress={(time, duration) => {
                    setProgress({ time, duration });
                    window.lastProgress = { time, duration };
                    window.progressEvents.push({ time, duration });
                  }}
                  onPlayingChange={(next) => {
                    setPlaying(next);
                    window.singlePlaying = next;
                    window.playingEvents.push(next);
                  }}
                />
              </>
            );
          }

          function joinedScenario(name) {
            if (name === 'vocals') {
              return { charts: vocalCharts, layout: 'side', audioBuffer: makeAudio(8), initialTime: 1 };
            }
            return {
              charts: mainCharts,
              layout: name === 'grid' ? 'grid' : 'side',
              audioBuffer: makeAudio(8),
              initialTime: 2,
              ...(name === 'main' ? { stageControls: overlayControls } : {}),
            };
          }

          function singleScenario(name) {
            if (name === 'visualOnly') {
              return { track: baseTrack, audioBuffer: makeAudio(8), initialTime: 2, visualOnly: true };
            }
            return { track: baseTrack, audioBuffer: makeAudio(8), initialTime: 2 };
          }

          const root = createRoot(document.getElementById('root'));
          let mountCount = 0;

          window.mountJoinedScenario = (name) => {
            mountCount += 1;
            window.joinedRef = null;
            window.__highway = null;
            window.progressEvents = [];
            window.playingEvents = [];
            window.lastProgress = null;
            window.joinedPlaying = null;
            root.render(
              <Shell>
                <JoinedHost key={name + '-' + mountCount} config={joinedScenario(name)} />
              </Shell>
            );
          };

          window.mountSingleScenario = (name) => {
            mountCount += 1;
            window.singleRef = null;
            window.__highway = null;
            window.progressEvents = [];
            window.playingEvents = [];
            window.lastProgress = null;
            window.singlePlaying = null;
            root.render(
              <Shell>
                <SingleHost key={name + '-' + mountCount} config={singleScenario(name)} />
              </Shell>
            );
          };

          window.testApi = {
            webglSupported: () => webglHighwaySupported(),
            setClassic: (on) => {
              if (highwayClassic() !== Boolean(on)) toggleHighwayClassic();
            },
            isClassic: () => highwayClassic(),
            dispatchAt: (x, y, options = {}) => {
              const target = document.elementFromPoint(x, y);
              if (!target) return { missing: true };
              const event = new WheelEvent('wheel', {
                deltaY: options.deltaY ?? 0,
                deltaMode: options.deltaMode ?? 0,
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                ctrlKey: Boolean(options.ctrlKey),
                metaKey: Boolean(options.metaKey),
              });
              const dispatchResult = target.dispatchEvent(event);
              return {
                prevented: event.defaultPrevented,
                dispatchResult,
                targetTag: target.tagName,
                targetId: target.id || '',
                targetClass: typeof target.className === 'string' ? target.className : '',
              };
            },
            lanePoint: (index) => {
              const lanes = document.querySelectorAll('.joined-highway-canvas');
              const lane = lanes[index];
              if (!lane) return null;
              const rect = lane.getBoundingClientRect();
              return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            },
            dispatchLaneWheel: (index, options = {}) => {
              const lanes = document.querySelectorAll('.joined-highway-canvas');
              const lane = lanes[index];
              if (!lane) return { missing: true };
              const rect = lane.getBoundingClientRect();
              const x = rect.left + rect.width / 2;
              const y = rect.top + rect.height / 2;
              const target = document.elementFromPoint(x, y);
              if (!target) return { missing: true };
              const event = new WheelEvent('wheel', {
                deltaY: options.deltaY ?? 0,
                deltaMode: options.deltaMode ?? 0,
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                ctrlKey: Boolean(options.ctrlKey),
                metaKey: Boolean(options.metaKey),
              });
              const dispatchResult = target.dispatchEvent(event);
              return {
                prevented: event.defaultPrevented,
                dispatchResult,
                targetTag: target.tagName,
                targetClass: typeof target.className === 'string' ? target.className : '',
                hitOwnLane: target === lane,
              };
            },
            dispatchSelectorWheel: (selector, options = {}) => {
              const node = document.querySelector(selector);
              if (!node) return { missing: true };
              const rect = node.getBoundingClientRect();
              const x = rect.left + rect.width / 2;
              const y = rect.top + rect.height / 2;
              return window.testApi.dispatchAt(x, y, options);
            },
            laneSummary: () => {
              const shared = document.querySelector('.joined-highway-shared-canvas');
              const lanes = [...document.querySelectorAll('.joined-highway-canvas')];
              return {
                shared: Boolean(shared),
                sharedPointerEvents: shared ? getComputedStyle(shared).pointerEvents : null,
                gridClass: document.querySelector('.joined-highway-grid')?.className || '',
                lanes: lanes.map((el, index) => {
                  const rect = el.getBoundingClientRect();
                  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                  return {
                    index,
                    tag: el.tagName,
                    className: el.className,
                    width: rect.width,
                    height: rect.height,
                    pointerEvents: getComputedStyle(el).pointerEvents,
                    hitIsLane: hit === el,
                    hitTag: hit?.tagName || '',
                    hitClass: typeof hit?.className === 'string' ? hit.className : '',
                  };
                }),
              };
            },
            labelSummary: () => {
              const labels = [...document.querySelectorAll('.joined-highway-label')];
              const label = labels[labels.length - 1];
              if (!label) return null;
              const rect = label.getBoundingClientRect();
              const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
              return {
                count: labels.length,
                pointerEvents: getComputedStyle(label).pointerEvents,
                hitIsLane: Boolean(hit?.classList?.contains('joined-highway-canvas')),
                hitClass: typeof hit?.className === 'string' ? hit.className : '',
                x: rect.left + rect.width / 2,
                y: rect.top + rect.height / 2,
              };
            },
            controlPoint: () => {
              const button = document.querySelector('#joined-test-control');
              if (!button) return null;
              const rect = button.getBoundingClientRect();
              return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            },
            canvasPoint: () => {
              const canvas = document.querySelector('canvas.highway-canvas');
              if (!canvas) return null;
              const rect = canvas.getBoundingClientRect();
              const x = rect.left + rect.width / 2;
              const y = rect.top + rect.height / 2;
              const hit = document.elementFromPoint(x, y);
              return { x, y, hitIsCanvas: hit === canvas, hitClass: typeof hit?.className === 'string' ? hit.className : '' };
            },
          };
        `,
        resolveDir: path.resolve(__dirname, ".."),
        loader: "jsx",
      },
      alias: { "@autochart/chart-writer": path.resolve(__dirname, "../shared/chartWriter.js") },
      bundle: true,
      plugins: [viteWorkers],
      outfile: path.join(tempRoot, "app.js"),
      format: "iife",
      platform: "browser",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" },
      logLevel: "silent",
    });
    await fs.copyFile(path.join(__dirname, "../src/styles.css"), path.join(tempRoot, "app.css"));
    await fs.writeFile(
      path.join(tempRoot, "index.html"),
      '<link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>'
    );

    win = new BrowserWindow({
      show: false,
      width: 1200,
      height: 820,
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === "error") console.error("wheel test renderer:", message);
    });
    await win.loadFile(path.join(tempRoot, "index.html"));
    const evaluate = (code) => win.webContents.executeJavaScript(code, true);
    const waitFor = async (code, label, timeout = 10000) => {
      const deadline = Date.now() + timeout;
      while (!(await evaluate(`Boolean(${code})`))) {
        if (Date.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const settle = async () => {
      await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    };
    const engineState = () =>
      evaluate(`(() => {
        const e = window.__highway?.engine;
        return e ? {
          running: e.running,
          songTime: e.songTime,
          chartTime: e.chartTime,
          chartTimeOffset: e.chartTimeOffset,
          chartOffset: e.chartOffset,
          duration: e.duration,
          hasAudio: e.hasAudio,
          playMode: e.playMode,
        } : null;
      })()`);
    const dispatchLane = (index, options) =>
      evaluate(`window.testApi.dispatchLaneWheel(${index}, ${JSON.stringify(options)})`);
    const seekJoined = async (time) => {
      await evaluate(`window.joinedRef.current.seek(${time})`);
      await waitFor(
        `Math.abs(window.__highway.engine.songTime - ${time}) < 1e-4 && Math.abs(window.joinedRef.current.getProgress().time - ${time}) < 1e-4`,
        `joined seek to ${time}`
      );
    };
    const readyJoined = () =>
      waitFor(
        "window.joinedRef?.current?.isReady() && window.__highway?.engine?.hasAudio && window.__highway.engine.duration > 0",
        "joined compare ready"
      );
    const readySingle = () =>
      waitFor(
        "window.singleRef?.current?.isReady() && window.__highway?.engine?.hasAudio && window.__highway.engine.duration > 0",
        "single preview ready"
      );
    const mountJoined = async (name) => {
      await evaluate(`window.mountJoinedScenario(${JSON.stringify(name)})`);
      await readyJoined();
      await settle();
    };

    const webgl = await evaluate("window.testApi.webglSupported()");
    assert.equal(webgl, true, "this regression expects WebGL2 shared compare surfaces to be available");

    // ---- Joined compare, side layout, shared WebGL and mixed offsets ----
    await mountJoined("main");
    assert.equal(await evaluate("window.testApi.isClassic()"), false);
    let summary = await evaluate("window.testApi.laneSummary()");
    assert.equal(summary.shared, true, "WebGL compare uses the shared canvas");
    assert.equal(summary.sharedPointerEvents, "none", "shared WebGL canvas lets wheel hit the lane slot");
    assert.deepEqual(summary.lanes.map((lane) => lane.tag), ["CANVAS", "DIV", "DIV"], "vocal canvas plus shared WebGL slot divs");
    assert.equal(summary.lanes.length, 3);
    for (const lane of summary.lanes) {
      assert.ok(lane.width > 100 && lane.height > 100, `lane ${lane.index} has real dimensions`);
      assert.equal(lane.hitIsLane, true, `wheel target over lane ${lane.index} is the lane surface (${lane.hitTag} ${lane.hitClass})`);
      assert.equal(lane.pointerEvents, "auto");
    }
    const label = await evaluate("window.testApi.labelSummary()");
    assert.equal(label.pointerEvents, "none");
    assert.equal(label.hitIsLane, true, "wheel over a lane label hits the lane surface beneath it");

    assert.equal(await evaluate("window.__highway.engine.chartTimeOffset"), 1, "engine follows the base guitar chart, not the first vocal chart");
    assert.equal(await evaluate("window.__highway.engine.chartOffset"), 0.4, "base song offset is mounted on the engine");
    await seekJoined(1);
    for (const expected of [0.5, 0, 0]) {
      await dispatchLane(2, { deltaY: 120 });
      close((await engineState()).songTime, expected, "wheel down crosses the base chart's lead-in and stops at zero");
    }
    await seekJoined(2);

    // Base chart is 120 BPM (0.5s beats), offset by compareOffset 1.0.
    // The leading vocal chart is 60 BPM and must not drive the step size.
    let result = await dispatchLane(1, { deltaY: -120 });
    assert.equal(result.prevented, true, "wheel up over the base lane is handled");
    assert.equal(result.hitOwnLane, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 2.5) < 1e-4", "wheel up reaches the next base beat");
    let state = await engineState();
    close(state.songTime, 2.5, "wheel up is one base beat forward");
    close(state.chartTime, 1.5, "base chart time after wheel up");
    await waitFor("Math.abs(window.joinedRef.current.getProgress().time - 2.5) < 1e-4", "joined progress follows wheel up");
    close(await evaluate("window.lastProgress.time"), 2.5, "joined onProgress receives the wheel seek");
    close(await evaluate("window.lastProgress.duration"), 8, "joined onProgress keeps the duration");

    result = await dispatchLane(2, { deltaY: 120 });
    assert.equal(result.prevented, true);
    assert.equal(result.hitOwnLane, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 2) < 1e-4", "wheel down over the shifted lane");
    close((await engineState()).chartTime, 1, "shifted chart shares the base timeline");
    await waitFor("Math.abs(window.joinedRef.current.getProgress().time - 2) < 1e-4", "joined progress follows wheel down");

    // Delta modes: two lines is a notch; a page delta of 0.1 is 40px (a glide step).
    result = await dispatchLane(0, { deltaY: -2, deltaMode: 1 });
    assert.equal(result.prevented, true);
    assert.equal(result.targetClass, "joined-highway-canvas");
    assert.equal(result.hitOwnLane, true, "vocal lane canvas accepts the wheel");
    await waitFor("Math.abs(window.__highway.engine.songTime - 2.5) < 1e-4", "line-mode wheel step");

    result = await dispatchLane(1, { deltaY: 0.1, deltaMode: 2 });
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 2) < 1e-4", "page-mode wheel step");
    close((await engineState()).chartTime, 1, "page-mode step lands on the previous beat");

    // Trackpad accumulation: the first two small deltas don't step or move;
    // the third reaches -40px and steps forward. All are prevented from scrolling.
    result = await dispatchLane(2, { deltaY: -15 });
    assert.equal(result.prevented, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    close((await engineState()).songTime, 2, "first trackpad delta does not seek");
    result = await dispatchLane(2, { deltaY: -15 });
    assert.equal(result.prevented, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    close((await engineState()).songTime, 2, "second trackpad delta does not seek");
    result = await dispatchLane(2, { deltaY: -15 });
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 2.5) < 1e-4", "third trackpad delta steps forward");

    // Ctrl/Meta wheel are left to the browser.
    let before = await engineState();
    result = await dispatchLane(1, { deltaY: -120, ctrlKey: true });
    assert.equal(result.prevented, false, "Ctrl+wheel is ignored");
    close((await engineState()).songTime, before.songTime, "Ctrl+wheel does not seek");
    result = await dispatchLane(1, { deltaY: -120, metaKey: true });
    assert.equal(result.prevented, false, "Meta+wheel is ignored");
    close((await engineState()).songTime, before.songTime, "Meta+wheel does not seek");

    // A stage control overlay is not a lane: the wheel over it is not ours.
    const control = await evaluate("window.testApi.controlPoint()");
    result = await evaluate(`window.testApi.dispatchAt(${control.x}, ${control.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, false, "wheel over an overlay control is ignored");
    assert.equal(result.targetId, "joined-test-control");
    close((await engineState()).songTime, before.songTime, "wheel over a control does not seek");

    // The label is pointer-events: none, so wheel over it reaches the lane.
    result = await evaluate(`window.testApi.dispatchAt(${label.x}, ${label.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, true, "wheel over the label reaches the lane beneath");
    assert.equal(result.targetClass, "joined-highway-canvas");
    await waitFor("Math.abs(window.__highway.engine.songTime - 3) < 1e-4", "wheel over the label steps forward");

    // Clamp at the end of the song.
    await seekJoined(8);
    result = await dispatchLane(1, { deltaY: -120 });
    assert.equal(result.prevented, true);
    await settle();
    close((await engineState()).songTime, 8, "wheel forward clamps at the song end");
    close(await evaluate("window.joinedRef.current.getProgress().time"), 8, "progress stays clamped at the song end");
    console.log("joined compare shared WebGL side-layout wheel regressions passed");

    // ---- Joined compare, grid layout ----
    await mountJoined("grid");
    summary = await evaluate("window.testApi.laneSummary()");
    assert.equal(summary.shared, true);
    assert.ok(summary.gridClass.includes("is-grid"), "grid layout applied");
    assert.equal(summary.lanes.length, 3);
    for (const lane of summary.lanes) {
      assert.equal(lane.hitIsLane, true, `grid lane ${lane.index} is the hit target`);
    }
    for (let lane = 0; lane < 3; lane += 1) {
      await seekJoined(2);
      result = await dispatchLane(lane, { deltaY: -120 });
      assert.equal(result.prevented, true, `grid lane ${lane} handles wheel`);
      assert.equal(result.hitOwnLane, true);
      await waitFor(`Math.abs(window.__highway.engine.songTime - 2.5) < 1e-4`, `grid lane ${lane} steps forward`);
    }
    console.log("joined compare shared WebGL grid-layout wheel regressions passed");

    // ---- Joined compare, classic canvas look ----
    await evaluate("window.testApi.setClassic(true)");
    await mountJoined("main");
    assert.equal(await evaluate("window.testApi.isClassic()"), true);
    summary = await evaluate("window.testApi.laneSummary()");
    assert.equal(summary.shared, false, "classic look uses per-lane canvases");
    assert.deepEqual(summary.lanes.map((lane) => lane.tag), ["CANVAS", "CANVAS", "CANVAS"]);
    for (const lane of summary.lanes) {
      assert.equal(lane.hitIsLane, true, `classic lane ${lane.index} is the hit target`);
    }
    await seekJoined(2);
    result = await dispatchLane(2, { deltaY: -120 });
    assert.equal(result.prevented, true);
    assert.equal(result.targetTag, "CANVAS");
    await waitFor("Math.abs(window.__highway.engine.songTime - 2.5) < 1e-4", "classic canvas wheel up");
    result = await dispatchLane(0, { deltaY: 120 });
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 2) < 1e-4", "classic vocal canvas wheel down");
    await evaluate("window.testApi.setClassic(false)");
    console.log("joined compare classic-canvas wheel regressions passed");

    // ---- Joined compare, vocals only ----
    await mountJoined("vocals");
    summary = await evaluate("window.testApi.laneSummary()");
    assert.equal(summary.shared, false);
    assert.equal(summary.gridClass, "", "vocals-only compare has no highway grid");
    assert.deepEqual(summary.lanes.map((lane) => lane.tag), ["CANVAS", "CANVAS"]);
    for (const lane of summary.lanes) assert.equal(lane.hitIsLane, true, "vocal band canvas is the hit target");
    await seekJoined(1);
    result = await dispatchLane(0, { deltaY: -120 });
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 1.25) < 1e-4", "vocals-only base timeline wheel up");
    result = await dispatchLane(1, { deltaY: 120 });
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.songTime - 0.75) < 1e-4", "vocals-only wheel down");
    await waitFor("Math.abs(window.joinedRef.current.getProgress().time - 0.75) < 1e-4", "vocals-only progress follows");
    console.log("joined compare vocals-only wheel regressions passed");

    // ---- Playing: paused on the first effective step, not on a small no-step delta ----
    await mountJoined("main");
    await seekJoined(2);
    await evaluate("window.joinedRef.current.play()");
    await waitFor("window.__highway.engine.running === true", "joined compare playing");
    await waitFor("window.joinedPlaying === true", "joined playing state reported");
    result = await dispatchLane(1, { deltaY: 15 });
    assert.equal(result.prevented, true, "small trackpad delta still stops page scroll");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(await evaluate("window.__highway.engine.running"), true, "small no-step delta does not pause playback");
    assert.equal(await evaluate("window.joinedPlaying"), true);
    const beforePause = (await engineState()).chartTime;
    result = await dispatchLane(1, { deltaY: 30 });
    assert.equal(result.prevented, true, "effective step is handled");
    await waitFor("window.__highway.engine.running === false", "effective wheel step pauses playback");
    await waitFor("window.joinedPlaying === false", "pause state reported to parent");
    state = await engineState();
    assert.ok(Number.isFinite(state.chartTime), "chart time after pause");
    const beats = state.chartTime / 0.5;
    close(beats, Math.round(beats), "paused wheel lands on a base beat", 1e-3);
    assert.ok(state.chartTime <= beforePause + 1e-6, "wheel down steps back from the playing playhead");
    close(state.songTime - 1, state.chartTime, "paused seek keeps the base compare offset");
    await waitFor(
      `Math.abs(window.joinedRef.current.getProgress().time - ${state.songTime}) < 1e-4`,
      "paused progress follows the wheel seek"
    );
    close(await evaluate("window.lastProgress.time"), state.songTime, "paused onProgress time");
    console.log("joined compare pause-on-first-step wheel regressions passed");

    // ---- Single preview regressions: beat default, edit snap, play-mode restriction, visualOnly ----
    await evaluate("window.mountSingleScenario('single')");
    await readySingle();
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2) < 1e-4", "single preview initial time");
    const canvasPoint = await evaluate("window.testApi.canvasPoint()");
    assert.equal(canvasPoint.hitIsCanvas, true, "single preview canvas is the hit target");
    result = await evaluate(`window.testApi.dispatchAt(${canvasPoint.x}, ${canvasPoint.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, true);
    assert.equal(result.targetClass, "highway-canvas");
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2.5) < 1e-4", "single preview wheel up beat");

    await evaluate("window.singleRef.current.setWheelSnap('1/16'); window.singleRef.current.seek(2)");
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2) < 1e-4", "single preview edit snap seek");
    result = await evaluate(`window.testApi.dispatchAt(${canvasPoint.x}, ${canvasPoint.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2.125) < 1e-4", "single preview wheel uses the edit snap");
    await evaluate("window.singleRef.current.setWheelSnap(null); window.singleRef.current.seek(2)");
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2) < 1e-4", "single preview snap cleared");
    result = await evaluate(`window.testApi.dispatchAt(${canvasPoint.x}, ${canvasPoint.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2.5) < 1e-4", "single preview returns to beat steps");

    await evaluate("window.singleRef.current.seek(0.1)");
    await waitFor("Math.abs(window.__highway.engine.chartTime - 0.1) < 1e-4", "single preview low seek");
    result = await evaluate(`window.testApi.dispatchAt(${canvasPoint.x}, ${canvasPoint.y}, { deltaY: 120 })`);
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.chartTime) < 1e-4", "single preview wheel clamps at song start");

    await evaluate("window.singleRef.current.seek(2)");
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2) < 1e-4", "single preview before play mode");
    await evaluate("document.querySelector('.stage-play-toggle').click()");
    await waitFor("window.__highway.engine.playMode === true", "single preview play mode");
    before = await engineState();
    result = await evaluate(`window.testApi.dispatchAt(${canvasPoint.x}, ${canvasPoint.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, false, "play mode ignores wheel without stopping scroll prevention elsewhere");
    close((await engineState()).chartTime, before.chartTime, "play mode does not wheel seek");
    await evaluate("document.querySelector('.stage-play-toggle').click()");
    await waitFor("window.__highway.engine.playMode === false", "single preview leaves play mode");
    await evaluate("window.singleRef.current.seek(2)");
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2) < 1e-4", "single preview after play mode");
    result = await evaluate(`window.testApi.dispatchAt(${canvasPoint.x}, ${canvasPoint.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, true);
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2.5) < 1e-4", "single preview wheel works again after play mode");

    await evaluate("window.mountSingleScenario('visualOnly')");
    await readySingle();
    await waitFor("Math.abs(window.__highway.engine.chartTime - 2) < 1e-4", "visualOnly initial time");
    const visualPoint = await evaluate("window.testApi.canvasPoint()");
    before = await engineState();
    result = await evaluate(`window.testApi.dispatchAt(${visualPoint.x}, ${visualPoint.y}, { deltaY: -120 })`);
    assert.equal(result.prevented, false, "visualOnly stage ignores wheel");
    close((await engineState()).chartTime, before.chartTime, "visualOnly does not wheel seek");
    console.log("single preview wheel, edit snap, play-mode and visualOnly regressions passed");
  } finally {
    win?.destroy();
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

app.whenReady().then(main).then(() => app.exit(0)).catch((error) => {
  console.error(error);
  app.exit(1);
});
