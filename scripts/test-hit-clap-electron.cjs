#!/usr/bin/env node
// Run with: npx electron scripts/test-hit-clap-electron.cjs
// The editors' clap (src/highway/hitClap.js) against the song's sound:
// a real GameEngine plays a file of clicks in a real AudioContext while both
// are recorded, and every clap must land with its click - at full and half
// speed, over a loop's jump back, after an edit while playing, and with a
// streamed file (which stays silent slowed down, unless a stem plays). Nothing is heard: the page is muted.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const { build } = require("esbuild");
const viteWorkers = require("./esbuild-vite-workers.cjs");

const ROOT = path.resolve(__dirname, "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-hit-clap-"));
app.setPath("userData", path.join(temp, "user-data"));
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const PAGE = `
import { GameEngine } from "./src/highway/GameEngine.js";
import { bufferStream } from "./src/highway/timeStretch.js";
import { attachHitClap, setHitClap } from "./src/highway/hitClap.js";
const RATE = 48000, SECONDS = 12, STEP = 0.4, FIRST = 0.4;
const clicks = [];
for (let i = 0; FIRST + i * STEP < SECONDS - 0.2; i += 1) clicks.push(FIRST + i * STEP);
// A 16-bit wav with a short tone burst on each click.
function wav() {
  const n = RATE * SECONDS, bytes = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (at, s) => [...s].forEach((c, i) => bytes.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); bytes.setUint32(4, 36 + n * 2, true); text(8, "WAVEfmt "); bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true); bytes.setUint32(24, RATE, true); bytes.setUint32(28, RATE * 2, true);
  bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true); text(36, "data"); bytes.setUint32(40, n * 2, true);
  // Quiet tones under the clicks, so slowing down has something to match.
  const sound = new Float32Array(n);
  for (let i = 0; i < n; i += 1) for (const hz of [110, 277, 659]) sound[i] += 700 * Math.sin((i / RATE) * hz * 6.2832);
  for (const time of clicks) for (let i = 0; i < RATE * 0.02; i += 1)
    sound[Math.round(time * RATE) + i] += Math.cos(i * 0.4) * 26000 * Math.exp(-i / (RATE * 0.006));
  for (let i = 0; i < n; i += 1) bytes.setInt16(44 + i * 2, sound[i], true);
  return bytes.buffer;
}
const renderer = { draw() {}, setNotes() {}, reset() {}, restart() {}, strike() {}, hit() {}, hitNote() {}, clearEffects() {} };
// When each clap was told to start: the recorder below can lose a moment,
// which moves the song and the claps alike but not these.
const planned = [];
const start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (at, ...rest) {
  if (this.buffer && this.buffer.duration < 0.1) planned.push(at);
  return start.call(this, at, ...rest);
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
// Loud enough to be the click itself: a stretched one can have a faint copy
// just before it, where two pieces cross.
function onsets(chunks, rate) {
  const out = []; let quiet = 1e9, at = 0;
  for (const chunk of chunks) for (const value of chunk) {
    if (Math.abs(value) > 0.4) { if (quiet > rate * 0.12) out.push(at / rate); quiet = 0; } else quiet += 1;
    at += 1;
  }
  return out;
}
window.run = async ({ speed = 1, stream = false, stem = false, loop = null, edit = false, seconds = 4, from = 0 }) => {
  planned.length = 0;
  const engine = new GameEngine(renderer);
  attachHitClap(engine);
  engine.setSpeed(speed);
  if (stream) await engine.loadAudioUrl(URL.createObjectURL(new Blob([wav()], { type: "audio/wav" })), { ownsUrl: true, durationHint: SECONDS });
  else await engine.loadAudio(wav());
  const ctx = engine.audioCtx;
  // A stem picked on a streamed song plays in the file's place.
  if (stem) engine.setStream(bufferStream(await engine.decodeAudio(wav())));
  const loops = loop ? [{ start: loop[0], end: loop[1] }] : [];
  // With an edit, every other hit is missing until it's put in while playing.
  setHitClap({ times: edit ? clicks.filter((_, i) => i % 2 === 0) : clicks, loops, volume: 1 });
  const merge = ctx.createChannelMerger(2), tap = ctx.createScriptProcessor(1024, 2, 1), song = [], claps = [];
  tap.onaudioprocess = (e) => { song.push(e.inputBuffer.getChannelData(0).slice()); claps.push(e.inputBuffer.getChannelData(1).slice()); };
  engine.gainNode.connect(merge, 0, 0); merge.connect(tap); tap.connect(ctx.destination);
  engine.seek(from);
  await engine.play();
  engine.clapper.gain.connect(merge, 0, 1);
  let jumps = 0, last = null;
  const watch = loop && setInterval(() => {
    const time = engine.chartTime;
    if (last !== null && last < loop[1] && time >= loop[1]) { jumps += 1; last = null; engine.seek(loop[0]); } else last = time;
  }, 8);
  if (edit) { await wait(seconds * 450); setHitClap({ times: clicks, loops, volume: 1 }); await wait(seconds * 550); }
  else await wait(seconds * 1000);
  clearInterval(watch);
  engine.pause(); await wait(150);
  const result = { planned: [...planned], jumps, song: onsets(song, ctx.sampleRate), claps: onsets(claps, ctx.sampleRate) };
  setHitClap(null); engine.dispose();
  return result;
};
`;

async function main() {
  await build({
    plugins: [viteWorkers], absWorkingDir: ROOT, stdin: { contents: PAGE, resolveDir: ROOT, loader: "js" },
    bundle: true, outfile: path.join(temp, "app.js"), format: "iife", platform: "browser", logLevel: "silent",
    define: { "import.meta.env.DEV": "false" },
  });
  fs.writeFileSync(path.join(temp, "index.html"), '<meta charset="utf-8"><script src="app.js"></script>');
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  win.webContents.setAudioMuted(true);
  await win.loadFile(path.join(temp, "index.html"));
  // `off`: the furthest a clap may be from its click, in ms. A streamed
  // file's clock is an estimate.
  const cases = [
    { name: "full speed", options: {}, off: 3, claps: 8 },
    { name: "half speed", options: { speed: 0.5, seconds: 5 }, off: 4, claps: 4 },
    { name: "quarter speed", options: { speed: 0.25, seconds: 6 }, off: 4, claps: 3 },
    { name: "three quarters, loop", options: { speed: 0.75, loop: [0.8, 2], from: 0.8, seconds: 5 }, off: 4, claps: 5 },
    { name: "loop", options: { loop: [0.8, 2], from: 0.8, seconds: 5 }, off: 3, claps: 8 },
    { name: "edit while playing", options: { edit: true }, off: 3, claps: 6 },
    { name: "streamed file", options: { stream: true }, off: 40, claps: 7 },
    { name: "streamed file, half speed, stem", options: { stream: true, stem: true, speed: 0.5, seconds: 5 }, off: 4, claps: 4 },
    { name: "streamed file, half speed", options: { stream: true, speed: 0.5, seconds: 5 }, off: 0, claps: 0, none: true },
  ];
  let failed = 0;
  for (const { name, options, off, claps, none } of cases) {
    const result = await win.webContents.executeJavaScript(`run(${JSON.stringify(options)})`, true);
    const gaps = result.claps.map((at) => result.song.map((s) => at - s).sort((a, b) => Math.abs(a) - Math.abs(b))[0] * 1000);
    // A loop's first hit is at the jump itself, where the song's own click
    // may be cut: only its claps' number is checked.
    const strays = gaps.filter((gap) => !(Math.abs(gap) <= off));
    const allowed = options.loop ? result.jumps + 1 : 0;
    // Within a loop's pass its hits stay their distance apart, the first too.
    const even = result.planned.slice(1).filter((at, i) => Math.abs(at - result.planned[i] - 0.4) < 0.001).length;
    // Silent, and really slowed: at full speed 12 clicks would go by.
    const ok = none ? !result.claps.length && result.song.length < 9
      : result.claps.length >= claps && strays.length <= allowed && (name !== "loop" || (result.jumps > 0 && even >= result.jumps * 2));
    if (!ok) failed += 1;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${result.claps.length} claps, ${result.song.length} clicks${options.loop ? `, ${result.jumps} jumps` : ""}, gaps ms ${gaps.map((gap) => gap.toFixed(1)).join(" ")}`);
  }
  win.destroy();
  if (failed) throw new Error(`${failed} hit clap case(s) failed`);
  console.log("hit clap timing passed");
}

app.on("window-all-closed", () => {});
app.on("quit", () => { try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* still in use */ } });
app.whenReady().then(main).then(() => app.exit(0), (error) => { console.error(error.stack || error); app.exit(1); });
