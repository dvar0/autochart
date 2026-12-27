// Run with: npx electron scripts/test-generation-queue.cjs
// Real React UI, preload IPC, and filesystem library; generation and LRCLIB
// lookups are held at deterministic checkpoints so order and races are repeatable.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, ipcMain } = require("electron");
const esbuild = require("esbuild");
const viteWorkers = require("./esbuild-vite-workers.cjs");
const library = require("../electron/libraryStore.cjs");
const { persistGeneratedTake } = require("../electron/generatedTake.cjs");
const chartWriter = require("../shared/chartWriter.js");
const ROOT = path.resolve(__dirname, "..");

const temp = fsSync.mkdtempSync(path.join(os.tmpdir(), "autochart-queue-"));
app.setPath("userData", path.join(temp, "user-data"));
let testWindow;

const chartFor = (difficulty) => chartWriter.writeChartText([[0, 0, 0], [192, 1, 0], [384, 2, 0]], {
  title: "Queue fixture", difficulty, resolution: 192, syncLines: ["0 = B 120000"],
}).text;

const drumsChartFor = (difficulty) => {
  const cap = difficulty[0].toUpperCase() + difficulty.slice(1);
  return `[Song]\n{\n  Name = "Queue fixture"\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n[${cap}Drums]\n{\n  0 = N 0 0\n  192 = N 1 0\n  384 = N 2 0\n}\n`;
};

const sampleVocals = () => ({
  resolution: 192,
  offset: 0,
  sync: { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }] },
  lines: [{ phrases: [[0, 768]], notes: [[0, 192, 60, "Hel-"], [192, 192, 62, "lo"]] }],
});

async function main() {
  const context = { userDataPath: temp, projectsFolder: path.join(temp, "projects") };
  const songsFolder = path.join(temp, "songs");
  const exportFolder = path.join(temp, "exported");
  await fs.mkdir(songsFolder);
  await fs.mkdir(exportFolder);
  const jobs = [];
  const errors = [];
  const awake = [];
  let win;
  let exportTaken = new Set();
  const audio = await fs.readFile(path.join(ROOT, "fixtures/demo/autochart-demo-30s.wav"));
  const expertChart = chartFor("expert");
  const seedSong = async (id, title, extra = {}) => library.saveSong(context, {
    record: {
      id, schemaVersion: 2, source: "generated", status: "new", createdAt: Date.now(), updatedAt: Date.now(),
      meta: { title, artist: "Test", favorite: false, durationSec: 30 },
      settings: { difficulty: "expert" }, chart: { text: "" }, versions: [], arrangements: [],
      ...extra,
    },
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: audio } },
  });
  try {
    await seedSong("alpha", "Alpha", {
      source: "generated", status: "charted", chart: { text: expertChart },
      versions: [{ id: "take_1", name: "Take 1", source: "generated", status: "charted", settings: { difficulty: "expert" }, chart: { text: expertChart } }],
      arrangements: [{ id: "arr_final", name: "Final Chart", kind: "difficulty-slots", slots: { easy: "", medium: "", hard: "", expert: "take_1" } }],
    });
    await seedSong("bravo", "Bravo");
    await seedSong("charlie", "Charlie", { source: "imported-chart", status: "charted", chart: { text: expertChart } });

    ipcMain.handle("settings:get", () => ({ setupComplete: true, cloneHeroLibraryFolder: songsFolder }));
    ipcMain.handle("library:listSongs", () => library.listSongSummaries(context));
    ipcMain.handle("library:getSong", (_event, id) => library.getSong(context, id));
    ipcMain.handle("library:saveSong", (_event, payload) => library.saveSong(context, payload));
    ipcMain.handle("library:patchSong", (_event, payload) => library.patchSong(context, payload));
    ipcMain.handle("library:getAssetSource", async (_event, { songId, fileName }) => {
      const source = await library.getMediaAssetSource(context, songId, fileName, "audio");
      return { kind: "project-asset", projectId: songId, fileName: source.name, ...source };
    });
    ipcMain.handle("library:getAssetUrl", async (_event, { songId, fileName }) => {
      const source = await library.getMediaAssetSource(context, songId, fileName);
      return pathToFileURL(source.path).href;
    });
    ipcMain.handle("library:saveSongToCloneHeroLibrary", (_event, { songId, versionId, format }) =>
      library.saveSongToCloneHeroLibrary(context, songId, songsFolder, { versionId, format }));
    ipcMain.handle("library:chooseExportFolder", () => {
      exportTaken = new Set();
      return { canceled: false, grant: "grant", path: exportFolder };
    });
    ipcMain.handle("library:exportSongToChosenFolder", (_event, { songId, versionId, format }) =>
      library.exportSongIntoFolder(context, songId, exportFolder, exportTaken, { versionId, format }));

    // Deterministic LRCLIB fixture responses.
    ipcMain.handle("lyrics:request", (_event, name, params) => {
      const q = String(params?.track_name || params?.q || "").toLowerCase();
      if (q.includes("alpha")) {
        const rec = {
          id: 101, trackName: "Alpha", artistName: "Test", albumName: "Demo", duration: 30,
          syncedLyrics: "[00:01.00] Hello world\n[00:04.00] Second line",
          plainLyrics: "Hello world\nSecond line",
        };
        return { ok: true, data: name === "get" ? rec : [rec] };
      }
      if (q.includes("bravo")) {
        if (name === "get") return { ok: true, data: null };
        return {
          ok: true,
          data: [
            { id: 201, trackName: "Bravo (Live)", artistName: "Test", duration: 40, syncedLyrics: "[00:02.00] Bravo live line", plainLyrics: "Bravo live line" },
            { id: 202, trackName: "Bravo", artistName: "Test", duration: 45, plainLyrics: "Bravo studio plain words" },
          ],
        };
      }
      return { ok: true, data: name === "get" ? null : [] };
    });

    ipcMain.handle("engine:getManifest", () => ({
      available: true,
      preferences: {},
      generators: [
        {
          id: "autochart.fretformer.v2-onnx",
          label: "Fretformer 2",
          setup: { ready: true },
          separation: { cacheSubdir: "htdemucs_6s", stemSet: "htdemucs_6s" },
          capabilities: { difficulties: ["easy", "medium", "hard", "expert"], descriptorKnobs: ["speed", "chords", "hopos", "taps", "movement"] },
        },
        {
          id: "autochart.fretformer.v3-drums-onnx",
          label: "Fretformer 3 Drums",
          setup: { ready: true },
          separation: { cacheSubdir: "stems_mel_stems", stemSet: "mel_stems" },
          capabilities: { instrument: "drums", difficulties: ["easy", "medium", "hard", "expert"], usesStemCache: true },
        },
        {
          id: "autochart.fretformer.v3-bass-onnx",
          label: "Fretformer 3 Bass",
          setup: { ready: false, status: "missing" },
          separation: { cacheSubdir: "stems_mel_stems", stemSet: "mel_stems" },
          capabilities: { instrument: "bass", difficulties: ["easy", "medium", "hard", "expert"], usesStemCache: true },
        },
        {
          id: "autochart.fretformer.v3-vocals-large-onnx",
          label: "Vocals Large",
          setup: { ready: true },
          separation: { cacheSubdir: "stems_mel_stems", stemSet: "mel_stems" },
          capabilities: { instrument: "vocals", difficulties: ["expert"], usesStemCache: true, lyrics: true, sampling: false },
        },
      ],
    }));
    ipcMain.handle("engine:keepAwake", (_event, on) => {
      awake.push(on);
    });
    ipcMain.handle("engine:generateChart", async (event, payload) => {
      const result = await new Promise((resolve, reject) => jobs.push({ payload, resolve, reject, sender: event.sender }));
      if (result.status === "canceled") return result;
      const saved = await persistGeneratedTake(context, payload.audio.projectId, result, payload);
      if (!event.sender.isDestroyed()) event.sender.send("engine:jobEvent", { type: "project_saved", projectId: payload.audio.projectId, jobId: result.jobId });
      return saved;
    });
    ipcMain.handle("engine:cancelJob", (_event, { jobId }) => {
      jobs.find((job) => job.payload.jobId === jobId)?.resolve({ jobId, status: "canceled" });
      return { ok: true, jobId, status: "canceling" };
    });
    ipcMain.handle("window:isFullscreen", () => false);

    await esbuild.build({
      plugins: [viteWorkers],
      absWorkingDir: ROOT,
      stdin: { contents: 'import React from "react"; import {createRoot} from "react-dom/client"; import App from "./src/App.jsx"; createRoot(document.getElementById("root")).render(<React.StrictMode><App /></React.StrictMode>);', resolveDir: ROOT, loader: "jsx" },
      bundle: true, outfile: path.join(temp, "app.js"), format: "iife", platform: "browser", jsx: "automatic",
      alias: { "@autochart/chart-writer": path.join(ROOT, "shared/chartWriter.js") },
      define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" }, logLevel: "silent",
    });
    await fs.copyFile(path.join(ROOT, "src/styles.css"), path.join(temp, "app.css"));
    await fs.writeFile(path.join(temp, "index.html"), '<meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
    win = new BrowserWindow({ show: false, width: 1600, height: 1000, webPreferences: { preload: path.join(ROOT, "electron/preload.cjs"), contextIsolation: true } });
    testWindow = win;
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === "error") errors.push(message);
    });
    await win.loadFile(path.join(temp, "index.html"));

    const evaluate = (code) => win.webContents.executeJavaScript(code, true);
    const waitFor = async (predicate, label) => {
      const deadline = Date.now() + 15000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}\n${await evaluate("document.body.innerText")}\n${errors.join("\n")}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const buttonNamed = (text) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`;
    const hasButton = (text) => evaluate(`Boolean(${buttonNamed(text)})`);
    const click = async (text) => {
      await waitFor(() => evaluate(`Boolean(${buttonNamed(text)}) && !${buttonNamed(text)}.disabled`), `button ${text}`);
      await evaluate(`(() => { ${buttonNamed(text)}.click(); return true; })()`);
    };
    const pageText = () => evaluate(`document.querySelector(".queue-panel")?.innerText || ""`);
    // A popover sits inside the queue panel and the window.
    const popFits = (selector) => evaluate(`(() => {
      const pop = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
      const panel = document.querySelector(".queue-panel").getBoundingClientRect();
      if (!pop || !pop.width) return "missing";
      const inside = pop.left >= panel.left && pop.right <= panel.right && pop.top >= panel.top && pop.bottom <= panel.bottom
        && pop.right <= window.innerWidth && pop.bottom <= window.innerHeight;
      return inside ? "fits" : JSON.stringify({ pop, panel });
    })()`);
    const song = (id) => library.getSong(context, id);
    const finish = (job) => {
      const part = job.payload.part || "guitar";
      if (part === "vocals") {
        return job.resolve({
          jobId: job.payload.jobId, status: "completed", chartText: expertChart,
          generatorId: "autochart.fretformer.v3-vocals-large-onnx", generatorLabel: "Vocals Large",
          report: { vocals: sampleVocals(), lyrics: { given: Boolean(job.payload.generation?.resolved?.lyrics), language: "en" } },
        });
      }
      if (part === "drums") {
        return job.resolve({
          jobId: job.payload.jobId, status: "completed", chartText: drumsChartFor(job.payload.difficulty),
          generatorId: "autochart.fretformer.v3-drums-onnx", generatorLabel: "Fretformer 3 Drums",
        });
      }
      return job.resolve({
        jobId: job.payload.jobId, status: "completed", chartText: chartFor(job.payload.difficulty),
        generatorId: "autochart.fretformer.v2-onnx", generatorLabel: "Fretformer 2",
      });
    };
    const send = (job, event) => job.sender.send("engine:jobEvent", { jobId: job.payload.jobId, ...event });
    const expectJobs = (count, label) => waitFor(() => jobs.length === count, label);

    // 1. Open the queue panel from the Library, verify the parts and the
    // disabled unavailable part (Bass).
    const partSwitch = (part) => `document.querySelector('.q-part[data-part="${part}"] [role=switch]')`;
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-toggle-btn"))'), "Library Queue button");
    await waitFor(() => evaluate('document.querySelectorAll(".tile").length === 3'), "Library tiles");
    await evaluate('document.querySelector(".queue-toggle-btn").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel open");
    await waitFor(() => evaluate('document.querySelectorAll(".q-part").length === 4'), "4 part rows");
    await waitFor(() => evaluate(`${partSwitch("bass")}.disabled`), "uninstalled Bass disabled");
    assert.equal(await evaluate('Boolean(document.querySelector(".q-part[data-part=bass] .q-part-name"))'), true, "Bass row should stay, disabled");
    assert.equal(await evaluate('document.querySelector(".q-start-btn").disabled'), true, "Start disabled when empty");
    assert.equal(await evaluate('document.querySelectorAll(".q-part[data-part=guitar] .q-diffs button").length'), 4, "guitar difficulties");
    // Each part picks its model where its name shows; vocals can also go
    // without one, and have no settings gear.
    const modelOptions = (part) => evaluate(`[...document.querySelectorAll('.q-part[data-part="${part}"] .q-model select option')].map(o => o.value)`);
    assert.deepEqual(await modelOptions("guitar"), ["autochart.fretformer.v2-onnx"], "guitar model menu");
    assert.deepEqual(await modelOptions("vocals"), ["autochart.fretformer.v3-vocals-large-onnx", "timed"], "vocals model menu");
    assert.equal(await evaluate('document.querySelector(".q-part[data-part=vocals] .q-model span").textContent.trim()'), "Vocals Large", "vocals model shown");
    assert.equal(await evaluate('Boolean(document.querySelector(".q-part[data-part=vocals] .q-part-gear"))'), false, "vocals settings gear");
    // No model means timed lyrics; picking the model back makes it sing.
    const pickVocals = (value) => evaluate(`(() => { const el = document.querySelector('.q-part[data-part="vocals"] .q-model select'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await pickVocals("timed");
    await waitFor(() => evaluate('document.querySelector(".q-part[data-part=vocals] .q-model span").textContent.trim() === "No model · timed lyrics"'), "vocals with no model");
    await pickVocals("autochart.fretformer.v3-vocals-large-onnx");
    await waitFor(() => evaluate('document.querySelector(".q-part[data-part=vocals] .q-model span").textContent.trim() === "Vocals Large"'), "vocals model picked back");

    // Turn Drums and Vocals on.
    await evaluate(`${partSwitch("drums")}.click()`);
    await evaluate(`${partSwitch("vocals")}.click()`);
    await waitFor(() => evaluate('document.querySelectorAll(".q-part.on").length === 3'), "Guitar, Drums and Vocals enabled");

    // 2. Click songs in the Library to add them, Add all for the rest, and
    // verify background lyrics lookup.
    await evaluate('document.querySelector(\'.tile[data-song-id="alpha"] .tile-select\').click()');
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 1'), "clicked song added");
    await evaluate('document.querySelector(\'.tile[data-song-id="bravo"] .tile-select\').click()');
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 2'), "second clicked song added");
    await click("Add all");
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 3'), "3 songs added");
    assert.equal(await evaluate(`${buttonNamed("Add all")}.disabled`), true, "Add all with every song in the queue");
    await waitFor(async () => (await pageText()).includes("Lyrics with times"), "Alpha lyrics found");
    await waitFor(async () => (await pageText()).includes("2 matches · pick one"), "Bravo multiple matches");
    await waitFor(async () => (await pageText()).includes("None found · model listens"), "Charlie no lyrics");
    const alphaBeforeRun = await song("alpha");
    assert.ok(alphaBeforeRun.parts?.vocals?.lyricSets?.length >= 1, "Alpha lyrics not saved as a lyric set");
    assert.ok(alphaBeforeRun.parts?.vocals?.lyricsPick, "Alpha lyrics not picked in record");
    // The lyrics popover opens in the panel and closes again from its chip.
    await evaluate(`document.querySelector('.q-row[data-song-id="bravo"] .q-lyr').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(".q-lyrics-pop"))'), "Bravo lyrics popover");
    await waitFor(async () => (await popFits(".queue-pop-place")) === "fits", "lyrics popover inside the panel");
    assert.equal(await evaluate('document.querySelectorAll(".q-lyrics-pop .q-pop-match").length'), 2, "Bravo matches listed");
    await evaluate(`document.querySelector('.q-row[data-song-id="bravo"] .q-lyr').click()`);
    await waitFor(() => evaluate('!document.querySelector(".q-lyrics-pop")'), "lyrics popover closed by its chip");
    console.log("setup and lyrics lookup: part rows, clicking songs, Add all, LRCLIB saved sets passed");

    // 3. Per-song part override: turn Vocals off for Charlie only.
    await evaluate(`document.querySelector('.q-row[data-song-id="charlie"] .q-parts button:last-child').click()`);
    await waitFor(() => evaluate(`document.querySelector('.q-row[data-song-id="charlie"] .q-lyr').textContent.trim() === "Vocals off"`), "Charlie vocals turned off");

    // 4. Open Guitar settings gear and set style knobs.
    await evaluate('document.querySelector(".q-part[data-part=guitar] .q-part-gear").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".q-part-pop"))'), "Guitar settings popover");
    assert.equal(await evaluate('Boolean(document.querySelector(".q-part-pop select, .q-part-pop .model-plate"))'), false, "the settings popover still picks the model");
    await waitFor(async () => (await popFits(".queue-pop-place")) === "fits", "settings popover inside the panel");
    const knobValue = (name) => evaluate(`document.querySelector('.q-part-pop .style-fader-track[aria-label=${JSON.stringify(name)}]').getAttribute("aria-valuetext")`);
    const setKnob = async (name, value) => {
      while ((await knobValue(name)) !== value) {
        const before = await knobValue(name);
        await evaluate(`document.querySelector('.q-part-pop .style-fader-track[aria-label=${JSON.stringify(name)}]').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))`);
        await waitFor(async () => (await knobValue(name)) !== before, `${name} stepped`);
      }
    };
    await setKnob("Density", "4");
    await evaluate('document.querySelector(".q-part-pop .q-pop-close").click()');

    // Enable save-when-done switch.
    await evaluate('document.querySelector(".queue-toggle [role=switch]").click()');
    await waitFor(() => evaluate('document.querySelector(".queue-toggle [role=switch]").getAttribute("aria-checked") === "true"'), "saveWhenDone on");

    // 5. Start queue: verify song-by-song order, pause-after-song, style knobs, lyrics in vocals job, and auto-save after last part.
    await click("Start");
    await expectJobs(1, "first job started");
    assert.deepEqual(awake.at(-1), true, "keepAwake enabled");
    const firstSongId = jobs[0].payload.audio.projectId;
    // Arm "Pause after this song" so the queue stops cleanly after finishing all parts of song 1.
    await click("Pause after this song");
    await waitFor(() => evaluate('document.querySelector(".q-btn.on")?.textContent.includes("Pause after this song")'), "Pause armed");

    // Progress event updates running row and rail.
    send(jobs[0], { type: "stage", stage: "transcription", status: "running" });
    send(jobs[0], { type: "partial_chart", committedBeats: 50, totalBeats: 100, noteLines: [] });
    await waitFor(async () => (await evaluate('document.querySelector(".rail-item[title=Library] .rail-count")?.textContent || ""')).endsWith("%"), "rail shows queue percent");
    await waitFor(() => evaluate('Boolean(document.querySelector(".q-row.is-run .q-pt.is-running .q-pt-ring"))'), "running part ring on the row");
    // The GPU brings the run down: it starts over on the CPU, from its beginning.
    const railPercent = async () => Number.parseInt(await evaluate('document.querySelector(".rail-item[title=Library] .rail-count")?.textContent || "0"'), 10);
    const beforeRestart = await railPercent();
    assert.ok(beforeRestart > 0, "no progress to lose");
    send(jobs[0], { type: "runtime_fallback", from: "auto", to: "cpu", reason: "Engine exited with code 3221225477", restarted: true });
    await waitFor(async () => (await railPercent()) < beforeRestart, "progress starts over with the run");
    await waitFor(() => evaluate('/on CPU/.test(document.querySelector(".q-row.is-run")?.textContent || "")'), "the row says the run is on the CPU");
    assert.equal(jobs.length, 1, "a run that starts over isn't a new job");

    // Finish all parts of song 1 (Guitar, Drums, Vocals -> 3 jobs for Alpha/Bravo, or 2 if Charlie is first).
    const expectedParts = firstSongId === "charlie" ? 2 : 3;
    const seenParts = [];
    for (let i = 0; i < expectedParts; i += 1) {
      await expectJobs(i + 1, `song 1 part ${i + 1}`);
      const job = jobs[i];
      assert.equal(job.payload.audio.projectId, firstSongId, "moved to another song before finishing song 1");
      const part = job.payload.part || "guitar";
      seenParts.push(part);
      if (part === "guitar") {
        assert.equal(job.payload.replaceFinal, true, "guitar queue job must replaceFinal");
        assert.equal(job.payload.generation.controls.knobs.speed, 4, "guitar knob lost");
      } else {
        assert.equal(job.payload.replaceFinal, false, "non-guitar part must not overwrite existing slots");
      }
      if (part === "vocals" && firstSongId === "alpha") {
        assert.ok(job.payload.generation.resolved.lyrics.includes("Hello world"), "vocals job missing saved lyrics");
      }
      finish(job);
    }
    // Pause-after-song stops after song 1 finishes and auto-saves it.
    await waitFor(() => hasButton("Start"), "paused after first song");
    assert.equal(jobs.length, expectedParts, "started second song despite Pause after this song");
    assert.equal(awake.at(-1), false, "keepAwake released after pause");
    const savedFiles = await fs.readdir(songsFolder);
    assert.equal(savedFiles.length, 1, "first song was not auto-saved after its last part");
    console.log("song-by-song, pause-after-song, parts and auto-save passed");

    // Export all as one .sng per song, every chart in the queue at once.
    await evaluate('document.querySelector(".queue-export-btn").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".export-menu"))'), "Export all menu");
    await evaluate('[...document.querySelectorAll(".export-menu-pick")].find(b => b.textContent.includes(".sng")).click()');
    await waitFor(async () => /Exported \d songs? to/.test(await pageText()), "Export all as .sng files");
    const exportedFiles = await fs.readdir(exportFolder);
    assert.ok(exportedFiles.length >= 1 && exportedFiles.every((name) => /^Test - \w+\.sng$/.test(name)), `exported ${exportedFiles}`);
    assert.doesNotMatch(await pageText(), /failed/i, "a .sng export failed");
    console.log("export all as .sng files passed");

    // 6. Failure on one part doesn't stop the song/batch; Retry on CPU works.
    await click("Start");
    await expectJobs(expectedParts + 1, "second song first part");
    const secondSongId = jobs[expectedParts].payload.audio.projectId;
    jobs[expectedParts].reject(new Error("WebGPU device lost: execution provider failed"));
    await expectJobs(expectedParts + 2, "carried on to next part after failure");
    await click("Stop");
    await waitFor(() => hasButton("Start"), "stopped cleanly");
    await waitFor(async () => (await pageText()).includes("Retry on CPU"), "Retry on CPU shown");

    // Retry on CPU for the failed part.
    const jobsBeforeRetry = jobs.length;
    await click("Retry on CPU");
    await expectJobs(jobsBeforeRetry + 1, "CPU retry started");
    const retryJob = jobs[jobsBeforeRetry];
    assert.equal(retryJob.payload.audio.projectId, secondSongId);
    assert.equal(retryJob.payload.hardwareMode, "cpu");
    await click("Stop");
    await waitFor(() => hasButton("Start"), "stopped after CPU retry check");
    console.log("recovery: carry on after failure, Stop and Retry on CPU passed");

    // 7. Clear finished removes song 1 and keeps unfinished songs.
    await click("Clear finished");
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 2'), "Clear finished removed completed song");

    // 8. Reload restores the queue waiting without auto-starting.
    const jobsBeforeReload = jobs.length;
    await win.webContents.reload();
    await waitFor(() => evaluate('Boolean(document.querySelector(".rail-item[title=Library]"))'), "rail after reload");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel open again after reload");
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 2'), "restored 2 songs after reload");
    assert.equal(jobs.length, jobsBeforeReload, "reload auto-started a job");
    console.log("clear finished and reload restore passed");

    // 9. A song's queued parts hold the engine turn: while its own queue runs,
    // the Library queue doesn't slip another song in.
    const ownSongId = await evaluate('document.querySelector(".q-row").dataset.songId');
    await evaluate('document.querySelector(".q-row .q-row-title").click()');
    await waitFor(() => hasButton("Generate chart"), "project open from the queue");
    const jobsBeforeOwn = jobs.length;
    await click("Generate chart");
    await expectJobs(jobsBeforeOwn + 1, "project guitar started");
    assert.equal(jobs[jobsBeforeOwn].payload.audio.projectId, ownSongId);
    const guitarPill = '[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === "Guitar")';
    await waitFor(() => evaluate(`Boolean(${guitarPill}.querySelector(".part-glyph.is-run .part-ring.is-indeterminate"))`), "guitar pill ring turns before progress");
    send(jobs[jobsBeforeOwn], { type: "stage", stage: "transcription", status: "running" });
    await waitFor(() => evaluate(`Boolean(${guitarPill}.querySelector(".part-ring:not(.is-indeterminate)"))`), "guitar pill ring fills with the run");
    assert.equal(await evaluate(`${guitarPill}.textContent.includes("%")`), false, "the pill shows a percent");
    await evaluate('[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === "Drums").click()');
    await waitFor(() => hasButton("Add to the queue"), "drums console offers the queue");
    await click("Add to the queue");
    await waitFor(() => evaluate('Boolean(document.querySelector(".part-pill .part-mark.is-wait"))'), "drums pill marked as waiting");
    const drumsPill = '[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === "Drums")';
    const drumsBox = () => evaluate(`(() => { const r = ${drumsPill}.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; })()`);
    assert.equal(await evaluate(`${drumsPill}.querySelector(".part-mark.is-wait").textContent`), "1", "drums place in the queue");
    const waitingBox = await drumsBox();
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel back");
    await click("Start");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeOwn + 1, "the Library queue started during the song's run");
    finish(jobs[jobsBeforeOwn]);
    await expectJobs(jobsBeforeOwn + 2, "queued drums started next");
    assert.equal(jobs[jobsBeforeOwn + 1].payload.part, "drums", "the Library queue slipped in between the song's runs");
    assert.equal(jobs[jobsBeforeOwn + 1].payload.audio.projectId, ownSongId);
    // Going from waiting to running doesn't move or resize the pill.
    await evaluate('document.querySelector(".rail-item[title=Project]").click()');
    await waitFor(() => evaluate(`Boolean(${drumsPill}?.querySelector(".part-glyph.is-run .part-ring"))`), "drums pill ring");
    assert.equal(await evaluate(`Boolean(${drumsPill}.querySelector(".part-mark"))`), false, "running drums still marked as waiting");
    assert.deepEqual(await drumsBox(), waitingBox, "the drums pill shifted when its run started");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel again");
    finish(jobs[jobsBeforeOwn + 1]);
    await expectJobs(jobsBeforeOwn + 3, "the Library queue carried on after the song's queue");
    await click("Stop");
    await waitFor(() => hasButton("Start"), "Library queue stopped");
    console.log("song queue: parts hold the engine turn passed");

    assert.deepEqual(errors, [], "renderer errors");
    console.log("generation queue: multi-part panel, lyrics, song-by-song, pause, auto-save, recovery and restore passed");
  } finally {
    win?.destroy();
    testWindow = null;
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch((error) => console.warn(`[cleanup] ${error.message}`));
  }
}

app.on("window-all-closed", () => {});
app.whenReady().then(main).then(() => app.quit()).catch((error) => {
  console.error(error);
  app.exit(1);
});
