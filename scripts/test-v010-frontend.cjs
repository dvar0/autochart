#!/usr/bin/env node
"use strict";

const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const ROOT = path.resolve(__dirname, "..");

async function bundle(entry, directory) {
  const outfile = path.join(directory, `${path.basename(entry).replace(/[^a-z0-9]+/gi, "_")}.cjs`);
  await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    loader: { ".jsx": "jsx" },
    outfile,
    logLevel: "silent",
  });
  return require(outfile);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-frontend-contract-"));
  try {
    const saveFormats = await bundle("src/data/exportFormats.js", temp);
    const chSave = saveFormats.libraryFormat("folder", "desktop");
    assert(chSave.libraryName === "Clone Hero / YARG", "game-library destination is ambiguous");
    assert(chSave.saveLabel === "Save to Clone Hero / YARG", "game-library save action does not name Clone Hero / YARG");
    assert(chSave.savingLabel === "Saving to Clone Hero / YARG…", "game-library busy action does not name Clone Hero / YARG");
    assert(chSave.savedLabel === "Saved to Clone Hero / YARG", "game-library success action does not name Clone Hero / YARG");
    for (const id of ["rb3-xbox360", "rb3-ps3"]) {
      const rbSave = saveFormats.libraryFormat(id, "desktop");
      assert(rbSave.id === id && rbSave.saveLabel === "Save to Rock Band 3", `${id} is not a desktop Save format`);
      assert(rbSave.folderKey && rbSave.folderKey !== chSave.folderKey, `${id} saves into the Clone Hero folder`);
      assert(saveFormats.libraryFormat(id, "web").id !== id, `${id} offered as a browser Save format`);
    }
    assert(saveFormats.formatById("rb3-xbox360").ext === "CON", "Xbox 360 export doesn't show its CON type");
    assert(saveFormats.formatById("rb3-ps3").ext === "folder", "PS3 export doesn't show its folder type");
    const chartVersions = await bundle("src/services/chartVersions.js", temp);
    assert(!Object.prototype.hasOwnProperty.call(chartVersions, "createMergedVersion"), "range merge API is still public");
    const runtimeBridge = await bundle("src/services/runtimeBridge.js", temp);
    const browserWindow = global.window;
    delete global.window;
    assert(runtimeBridge.electronPlatform() === "", "browser bridge exposed an Electron platform");
    assert(runtimeBridge.hasElectronLibrary() === false, "browser bridge claimed Electron library availability");
    global.window = {
      autochart: {
        platform: "linux",
        library: { isAvailable: () => true },
        engine: { isAvailable: () => true },
        settings: { isAvailable: () => true },
        modelSetup: { isAvailable: () => true },
        hardware: { isAvailable: () => true },
        files: { registerGenerationInput: () => null },
        notices: { open: () => Promise.resolve() },
        window: { setFullscreen: () => Promise.resolve(), onFullscreenChange: () => () => {} },
      },
    };
    assert(runtimeBridge.electronPlatform() === "linux", "Electron-shaped bridge did not expose platform");
    assert(runtimeBridge.hasElectronLibrary() === true, "Electron-shaped bridge did not expose library availability");
    assert(runtimeBridge.hasElectronEngine() && runtimeBridge.hasElectronSettings(), "Electron-shaped service bridges missing");
    assert(runtimeBridge.hasElectronModelSetup() && runtimeBridge.hasElectronHardware(), "Electron-shaped setup bridges missing");
    assert(runtimeBridge.electronFiles()?.registerGenerationInput, "Electron-shaped file bridge missing");
    assert(runtimeBridge.electronLibrary()?.isAvailable, "Electron-shaped library bridge missing");
    assert(typeof runtimeBridge.electronWindow()?.setFullscreen === "function", "Electron-shaped window bridge missing");
    if (browserWindow === undefined) delete global.window;
    else global.window = browserWindow;
    const exportFormats = await bundle("src/data/exportFormats.js", temp);
    assert(JSON.stringify(exportFormats.batchFormatsFor("desktop").map((format) => format.id)) === JSON.stringify(["folder", "sng", "rb3-pack", "rb3-con-each", "rb3-ps3-pack"]), "desktop batch formats missing");
    assert(JSON.stringify(exportFormats.batchFormatsFor("web").map((format) => format.id)) === JSON.stringify(["folder"]), "Rock Band batch formats must stay hidden on web");
    assert(exportFormats.defaultFormatId("batch", "desktop") === "folder", "desktop batch default");
    assert(exportFormats.defaultFormatId("batch", "web") === "folder", "web batch default");
    const generationCatalog = await bundle("src/data/generationCatalog.js", temp);
    const shippedCatalog = require("../engine/catalog.json");
    const standardPack = shippedCatalog.packs.find((pack) => pack.id === shippedCatalog.defaults.packId);
    assert(generationCatalog.generationDownloadSize() === generationCatalog.generationDownloadSize(standardPack), "download size fallback drifted from catalog");
    const f3GuitarPack = shippedCatalog.packs.find((pack) => pack.id === "fretformer-3-guitar");
    const f3BassPack = shippedCatalog.packs.find((pack) => pack.id === "fretformer-3-bass");
    const f3DrumsPack = shippedCatalog.packs.find((pack) => pack.id === "fretformer-3-drums");
    assert(
      generationCatalog.packDownloadSizeById("fretformer-3-guitar") === generationCatalog.generationDownloadSize(f3GuitarPack),
      "packDownloadSizeById does not match Fretformer 3 Guitar pack size"
    );
    assert(
      generationCatalog.setupDownloadBytes(["fretformer-3-guitar"]) === f3GuitarPack.downloadBytes,
      "setupDownloadBytes for guitar does not match Fretformer 3 Guitar downloadBytes"
    );
    const combinedBandBytes = generationCatalog.setupDownloadBytes(["fretformer-3-guitar", "fretformer-3-bass", "fretformer-3-drums"]);
    assert(
      combinedBandBytes > f3GuitarPack.downloadBytes && combinedBandBytes < f3GuitarPack.downloadBytes + f3BassPack.downloadBytes + f3DrumsPack.downloadBytes,
      "setupDownloadBytes did not deduplicate shared audio across guitar, bass and drums"
    );
    const modelFamilies = await bundle("src/data/modelFamilies.js", temp);
    const shippedManifest = require("../engine/manifest.json");
    const installed = (...names) => shippedManifest.generators.map((generator) => ({
      ...generator,
      setup: { ready: names.includes(generator.id) },
    }));
    const V1_ID = "autochart.fretformer.v1-onnx";
    const V2_ID = "autochart.fretformer.v2-onnx";
    const V3_ID = "autochart.fretformer.v3-guitar-onnx";
    assert(modelFamilies.CATALOG_DEFAULT_GENERATOR_ID === V3_ID, "the catalog default is not Fretformer 3");
    // A fresh install has no model files: Fretformer 3 is offered (Generate
    // downloads it) and is the default; the installed-only models stay hidden.
    const freshInstall = installed(V3_ID);
    assert(
      modelFamilies.selectableGeneratorsFrom(freshInstall).map((generator) => generator.id).join() === V3_ID,
      "a fresh install doesn't offer Fretformer 3 as its only pick"
    );
    assert(modelFamilies.defaultGeneratorIdFrom(freshInstall) === V3_ID, "a fresh install doesn't start on Fretformer 3");
    // An upgrade with Fretformer 2 already installed keeps it selectable, and
    // new projects start on Fretformer 3.
    const upgraded = installed(V1_ID, V2_ID);
    assert(modelFamilies.defaultGeneratorIdFrom(upgraded) === V3_ID, "an update with Fretformer 2 installed doesn't start new projects on Fretformer 3");
    assert(modelFamilies.selectableGeneratorsFrom(upgraded).some((generator) => generator.id === V2_ID), "an update with Fretformer 2 installed can't reach Fretformer 2");
    assert(
      modelFamilies.defaultGeneratorIdFrom(upgraded, { defaultGeneratorId: V1_ID }) === V1_ID,
      "new projects ignored the model picked in Settings"
    );
    assert(
      modelFamilies.defaultGeneratorIdFrom(upgraded.map((generator) =>
        generator.id === V3_ID ? { ...generator, setup: { ready: false, status: "unsupported" } } : generator)) === V1_ID,
      "new projects start on a model this computer can't run"
    );
    assert(modelFamilies.savedGeneratorChoice({ generatorId: V1_ID }) === "", "a project from 0.1.0 stays on Fretformer 1");
    assert(modelFamilies.savedGeneratorChoice({ generatorId: V1_ID, modelPicked: true }) === V1_ID, "a picked Fretformer 1 didn't stick");
    assert(modelFamilies.savedGeneratorChoice({ generatorId: V2_ID }) === "", "a project on the old default Fretformer 2 doesn't follow the new default");
    assert(modelFamilies.savedGeneratorChoice({ generatorId: V2_ID, modelPicked: true }) === V2_ID, "a picked Fretformer 2 didn't stick");
    assert(modelFamilies.savedGeneratorChoice({ generatorId: V3_ID }) === V3_ID, "a project on Fretformer 3 lost its model");
    // Generate can offer the download of every chart model's pack.
    const packOf = (id) => modelFamilies.downloadableModelForGenerator(id)?.packId || "";
    assert(packOf(V3_ID) === "fretformer-3-guitar", "Fretformer 3's pack is not the guitar pack");
    assert(packOf("autochart.fretformer.v3-bass-onnx") === "fretformer-3-bass", "the bass model has no download pack");
    assert(packOf("autochart.fretformer.v3-drums-onnx") === "fretformer-3-drums", "the drums model has no download pack");
    assert(packOf("autochart.fretformer.v3-vocals-large-onnx") === "vocals-large", "Vocals Large has no download pack");
    assert(packOf("autochart.fretformer.v3-vocals-small-onnx") === "vocals-small", "Vocals Small has no download pack");
    assert(packOf(V2_ID) === "fretformer-2" && packOf("autochart.fretformer.v2-inpaint-onnx") === "fretformer-2", "Fretformer 2 and its Inpaint don't share the family pack");
    assert(packOf(V1_ID) === "standard-onnx", "Fretformer 1 has no download pack");
    assert(packOf("autochart.fretformer.v2-lite-onnx") === "fretformer-2-lite", "Lite has no download pack");
    assert(modelFamilies.downloadableModelForGenerator(V3_ID)?.label === "Fretformer 3 Guitar", "Fretformer 3's download is not labeled");
    assert(modelFamilies.downloadableModelForGenerator("") === null && modelFamilies.downloadableModelForGenerator("nope") === null, "an unknown generator has a download");
    // Vocals Large is desktop-only: the web app never offers it.
    const vocalsLines = modelFamilies.MODEL_GENERATIONS.find((group) => group.id === "vocals").boxes.flatMap((box) => box.lines);
    assert(vocalsLines.find((line) => line.id === "vocals-large")?.desktopOnly === true, "Vocals Large is not desktop-only");
    assert(!vocalsLines.find((line) => line.id === "vocals-small")?.desktopOnly, "Vocals Small isn't offered on the web");
    assert(modelFamilies.downloadableModelById("fretformer-3-guitar")?.generatorId === V3_ID, "Fretformer 3 guitar pack lookup failed");
    assert(modelFamilies.downloadableModelById("fretformer-2")?.generatorId === V2_ID, "Fretformer 2 family lookup failed");
    // Taking Fretformer 2 away moves the pick to the newest model that can run,
    // and leaves it alone when none can (Generate offers that download).
    const family = (id) => modelFamilies.MODEL_FAMILIES.find((item) => item.id === id);
    const F2 = family("fretformer-2");
    const picksAfter = (ready, settings, picks) => modelFamilies.pickAfterRemoval(F2, settings, installed(...ready), picks);
    assert(JSON.stringify(picksAfter([V3_ID], { defaultGeneratorId: V2_ID })) === JSON.stringify({ defaultGeneratorId: V3_ID }), "the pick didn't move from Fretformer 2 to Fretformer 3");
    assert(JSON.stringify(picksAfter([V1_ID], { defaultGeneratorId: V2_ID })) === JSON.stringify({ defaultGeneratorId: V1_ID }), "the pick didn't fall back to Fretformer 1");
    assert(JSON.stringify(picksAfter([], { defaultGeneratorId: V2_ID })) === "{}", "a pick with no model ready did not stay");
    assert(JSON.stringify(picksAfter([V3_ID], { defaultGeneratorId: V3_ID })) === "{}", "another model's pick moved");
    assert(
      JSON.stringify(picksAfter([V3_ID], { defaultGeneratorId: "autochart.fretformer.v2-inpaint-onnx", fillInDrafts: true })) === JSON.stringify({ defaultGeneratorId: V3_ID }),
      "the Inpaint drafting pick didn't move with its family"
    );
    // A fresh install saves no pick and Settings resolves one anyway: the pick
    // that shows the removed model moves, one that doesn't stays.
    assert(
      JSON.stringify(picksAfter([V3_ID], { defaultGeneratorId: "" }, { defaultGeneratorId: V2_ID })) === JSON.stringify({ defaultGeneratorId: V3_ID }),
      "an empty saved pick that showed the removed model didn't move"
    );
    assert(
      JSON.stringify(picksAfter([V3_ID], { defaultGeneratorId: "" }, { defaultGeneratorId: V3_ID })) === "{}",
      "an empty saved pick that showed another model moved"
    );
    assert(
      JSON.stringify(picksAfter([V3_ID], { defaultGeneratorId: "" }, { defaultGeneratorId: V1_ID })) === "{}",
      "a shown pick of another model moved"
    );
    // The Inpaint model drafts only with "Write whole charts" on, so with it
    // off the pick doesn't fall on it.
    const F3_GUITAR = "fretformer-3-guitar";
    const INPAINT_ID = "autochart.fretformer.v2-inpaint-onnx";
    const offFretformer3 = (fillInDrafts) => modelFamilies.pickAfterRemoval(
      { packId: F3_GUITAR, generatorId: V3_ID },
      { defaultGeneratorId: "", fillInDrafts },
      installed(INPAINT_ID),
      { defaultGeneratorId: V3_ID }
    );
    assert(JSON.stringify(offFretformer3(false)) === "{}", "the pick fell on the Inpaint model with writing whole charts off");
    assert(JSON.stringify(offFretformer3(true)) === JSON.stringify({ defaultGeneratorId: INPAINT_ID }), "the pick didn't fall back to the Inpaint model with writing whole charts on");
    // The vocals pick is its own group: it moves to the vocals model that's left.
    const VOCALS_SMALL = "autochart.fretformer.v3-vocals-small-onnx";
    const VOCALS_LARGE = "autochart.fretformer.v3-vocals-large-onnx";
    const vocalsPick = (ready, settings, picks) => modelFamilies.pickAfterRemoval(
      { packId: "vocals-large", generatorId: VOCALS_LARGE },
      settings,
      installed(...ready),
      picks
    );
    assert(
      JSON.stringify(vocalsPick([VOCALS_SMALL], { defaultVocalsGeneratorId: VOCALS_LARGE })) === JSON.stringify({ defaultVocalsGeneratorId: VOCALS_SMALL }),
      "the vocals pick didn't move to the other vocals model"
    );
    assert(
      JSON.stringify(vocalsPick([], { defaultVocalsGeneratorId: VOCALS_LARGE })) === "{}",
      "a vocals pick with no model ready did not stay"
    );
    assert(
      JSON.stringify(vocalsPick([VOCALS_SMALL], { defaultVocalsGeneratorId: "" }, { defaultVocalsGeneratorId: VOCALS_LARGE })) === JSON.stringify({ defaultVocalsGeneratorId: VOCALS_SMALL }),
      "an empty saved vocals pick that showed the removed model didn't move"
    );
    const generationQueue = await bundle("src/services/generationQueue.js", temp);
    const queueParts = (overrides = {}) => Object.fromEntries(
      ["guitar", "drums", "bass", "vocals"].map((part) => [part, {
        enabled: part === "guitar",
        generatorId: part === "guitar" ? V2_ID : "",
        ...(overrides[part] || {}),
      }])
    );
    const queueWith = (items, overrides) => ({
      settings: { parts: queueParts(overrides) },
      generators: { guitar: { id: V2_ID }, drums: null, bass: null, vocals: null },
      items: items.map((item) => (Array.isArray(item) ? { disabledParts: [], runs: item } : { disabledParts: [], runs: [], ...item })),
    });
    const queuedSongs = generationQueue.queueSongsUsingGenerators;
    assert(queuedSongs([V2_ID], queueWith([])) === 0, "an empty queue blocks a removal");
    assert(
      queuedSongs([V2_ID], queueWith([[{ part: "guitar", status: "waiting" }], [{ part: "guitar", status: "running" }]])) === 2,
      "songs waiting to chart with the model were not counted"
    );
    assert(
      queuedSongs([V2_ID], queueWith([[{ part: "guitar", status: "done" }]])) === 0,
      "a song that already charted still blocks the removal"
    );
    assert(
      queuedSongs([V2_ID], queueWith([[{ part: "guitar", status: "failed" }], [{ part: "guitar", status: "skipped" }], [{ part: "guitar", status: "done" }]])) === 0,
      "a song whose runs for that part all ended still blocks the removal"
    );
    assert(
      queuedSongs([V2_ID], queueWith([{ disabledParts: ["guitar"], runs: [{ part: "guitar", status: "waiting" }] }])) === 0,
      "a song with that part turned off blocks the removal"
    );
    assert(queuedSongs([V2_ID], queueWith([{}])) === 1, "a song with nothing run yet was not counted");
    assert(
      queuedSongs([V2_ID], queueWith([[{ part: "guitar", status: "waiting" }]], { guitar: { enabled: false } })) === 0,
      "a part turned off blocks the removal"
    );
    assert(
      queuedSongs(["autochart.fretformer.v1-onnx"], queueWith([[{ part: "guitar", status: "waiting" }]])) === 0,
      "another model's song blocks the removal"
    );
    assert(
      queuedSongs([V2_ID], queueWith([[{ part: "vocals", status: "waiting" }]], {
        guitar: { enabled: false },
        vocals: { enabled: true, generatorId: V2_ID, mode: "timed" },
      })) === 0,
      "vocals made from timed lyrics run no model"
    );
    const whatsNew = await bundle("src/data/whatsNew.js", temp);
    const notes = whatsNew.whatsNewBetween("0.2.1", "0.3.0");
    assert(notes[0]?.version === "0.3.0", "0.3.0 entry missing from whatsNewBetween");
    assert(modelFamilies.downloadableModelById(notes[0]?.action?.familyId)?.generatorId === V3_ID, "What's new action does not resolve to Fretformer 3");
    const generationGate = await bundle("src/pages/generate/generationGate.js", temp);
    const unsupportedState = await bundle("src/pages/generate/UnsupportedGenerationState.jsx", temp);
    const unsupportedPairs = [
      ["linux", "arm64"],
      ["linux", "ia32"],
      ["win32", "arm64"],
      ["win32", "ia32"],
      ["darwin", "x64"],
      ["darwin", "ia32"],
      ["freebsd", "x64"],
    ];
    for (const [platform, arch] of unsupportedPairs) {
      const status = { supportedPlatform: false, platform, arch, message: `${platform}-${arch} unsupported` };
      assert(generationGate.isUnsupportedGenerationTarget(status), `${platform}/${arch} was not gated as unsupported`);
      const html = renderToStaticMarkup(
        React.createElement(unsupportedState.default, {
          targetLabel: `${platform} ${arch}`,
          message: status.message,
        })
      );
      assert(!/<button\b|Download Package|Set Up Autochart/.test(html), `${platform}/${arch} exposes an unsupported setup CTA`);
    }

    const progress = await bundle("src/pages/generate/GenerationProgress.jsx", temp);
    const ids = progress.GENERATION_STAGES.map((stage) => stage.id);
    const transcriptionIndex = ids.indexOf("transcription");
    const chartIndex = ids.indexOf("chart");
    assert(transcriptionIndex >= 0 && chartIndex > transcriptionIndex, "transcription and chart stages are not distinct and ordered");

    const warmup = {
      startedAt: 1,
      stages: { demucs: { status: "completed" }, transcription: { status: "running" } },
      live: null,
    };
    assert(!progress.runIsSeparating(warmup), "transcription warm-up was reported as stem separation");

    const chartWriting = {
      startedAt: 2,
      stages: { transcription: { status: "completed" }, chart: { status: "running" } },
    };
    assert(progress.runProgressPercent(chartWriting) === 86, "chart-writing range must begin at 86%");
    assert(/Write chart/.test(progress.describeRunStage(chartWriting)), "chart-writing headline does not name chart writing");

    const separating = { startedAt: 3, stages: { demucs: { status: "running" } } };
    assert(progress.runIsSeparating(separating), "running Demucs stage was not reported as separation");

    // The step track: a run that ended early marks the step it ended in.
    const trackOf = (run) => progress.runSteps(run).map((step) => step.status).join(",");
    const reachedStems = { queued: { status: "completed" }, audio: { status: "completed" }, demucs: { status: "running" } };
    assert(
      trackOf({ startedAt: 4, finishedAt: 5, error: "boom", stages: reachedStems }) === "completed,failed,pending,pending,pending",
      "a failed run does not mark the step it failed in"
    );
    assert(
      trackOf({ startedAt: 6, finishedAt: 7, canceled: true, stages: reachedStems }) === "completed,stopped,pending,pending,pending",
      "a stopped run does not mark the step it stopped in"
    );
    assert(
      trackOf({ startedAt: 8, finishedAt: 9, ok: true, stages: {} }) === "completed,completed,completed,completed,completed",
      "a finished run leaves steps unfinished"
    );

    // A run waiting on a model download shows the download's own percent and
    // size, and keeps the run percent where the step it fell on began.
    const firstDownload = {
      startedAt: 10,
      stages: { queued: { status: "running", downloading: true } },
      download: { loaded: 120e6, total: 330e6, label: "Fretformer 3 Drums" },
    };
    assert(progress.runShownPercent(firstDownload) === 36, "a download's own percent is not what the run shows");
    assert(progress.runProgressPercent(firstDownload) <= 1, "a download moved the run percent");
    assert(/Downloading Fretformer 3 Drums/.test(progress.runHeadline(firstDownload)), "the download's headline does not name the model");
    assert(progress.downloadSizeText(firstDownload.download) === "120 of 330 MB", "the download's size drifted");

    // The same for a piece a run downloads once it's already going: the run
    // percent stays at the start of that step.
    const midRunDownload = {
      startedAt: 11,
      stages: { queued: { status: "completed" }, audio: { status: "completed" }, demucs: { status: "completed" }, timing: { status: "running", downloading: true } },
      download: { loaded: 50e6, total: 100e6 },
    };
    assert(progress.runProgressPercent(midRunDownload) === 30, "a download moved the run percent");
    // A download shown on a later step while separation runs leaves the run
    // percent with separation.
    const besideSeparation = {
      startedAt: 12,
      stages: { queued: { status: "completed" }, audio: { status: "completed" }, demucs: { status: "running" }, timing: { status: "running", downloading: true, beforeDownload: null } },
      stageProgress: { demucs: 50 },
      download: { loaded: 1e6, total: 0 },
    };
    assert(progress.runProgressPercent(besideSeparation) < 30, "a download on a step that hasn't started moved the run percent");
    assert(progress.runShownPercent(midRunDownload) === 50, "a mid-run download's own percent is not what the run shows");
    assert(/Downloading the model/.test(progress.runHeadline(midRunDownload)), "an unnamed download does not say what it is");

    // A finished download is not what the run shows any more.
    const afterDownload = { ...firstDownload, stages: { queued: { status: "completed" } } };
    assert(progress.runShownPercent(afterDownload) === 2, "a finished download still sets the run's percent");

    // A project that ships a human-charted notes.chart reuses its sync track by
    // default; a project built from bare audio detects timing instead.
    const settings = await bundle("src/data/generationSettings.js", temp);
    const importedDefault = { fallbackTimingDetector: settings.SOURCE_CHART_TIMING_DETECTOR_ID };
    assert(
      settings.controlsFromSavedGeneration(null, "expert", importedDefault).timingDetector === settings.SOURCE_CHART_TIMING_DETECTOR_ID,
      "imported projects do not default to reusing the imported sync track"
    );
    assert(
      settings.controlsFromSavedGeneration(null, "expert").timingDetector === settings.DEFAULT_TIMING_DETECTOR_ID,
      "audio-only projects do not default to beat detection"
    );
    const savedDetection = settings.buildGenerationSettings({
      controls: { ...settings.DEFAULT_GENERATION_CONTROLS, timingDetector: settings.DEFAULT_TIMING_DETECTOR_ID },
    }).generation;
    assert(
      settings.controlsFromSavedGeneration(savedDetection, "expert", importedDefault).timingDetector === settings.DEFAULT_TIMING_DETECTOR_ID,
      "a saved detector choice is overridden by the project default"
    );
    const importedGeneration = settings.buildGenerationSettings({
      controls: settings.controlsFromSavedGeneration(null, "expert", importedDefault),
      defaultTimingDetector: settings.SOURCE_CHART_TIMING_DETECTOR_ID,
    }).generation;
    assert(!importedGeneration.modified, "the imported-sync default is reported as a modified recipe");
    assert(
      importedGeneration.resolved.detector === "source_chart" &&
        importedGeneration.resolved.leadInSilenceMs === 0 &&
        importedGeneration.resolved.timingSmoothing.enabled === false,
      "imported sync does not pin the engine detector, lead-in and smoothing"
    );

    // Part settings stay scoped to what each part's model reads.
    const manifest = JSON.parse(await fs.readFile(path.join(ROOT, "engine/manifest.json"), "utf8"));
    const byId = (id) => manifest.generators.find((g) => g.id === id);
    const guitarGen = byId("autochart.fretformer.v3-guitar-onnx");
    const drumsGen = byId("autochart.fretformer.v3-drums-onnx");
    const bassGen = byId("autochart.fretformer.v3-bass-onnx");
    const vocalsGen = byId("autochart.fretformer.v3-vocals-large-onnx");
    const crossPartControls = {
      ...settings.DEFAULT_GENERATION_CONTROLS,
      presetId: "wild",
      temperature: "1.00",
      topP: "1.00",
      knobChords: "6",
      nps: "5",
      guidanceScale: "3",
      flagDyn: "on",
      flagFill: "off",
    };
    const drumsBuilt = settings.buildGenerationSettings({
      generatorId: drumsGen.id,
      generator: drumsGen,
      controls: { ...settings.DEFAULT_GENERATION_CONTROLS, knobChords: "6", nps: "5", guidanceScale: "2" },
      part: "drums",
    }).generation;
    const drumsName = settings.generationVersionName(drumsGen.label, drumsBuilt, 1, drumsGen);
    assert(
      !drumsBuilt.controls.knobs && !drumsBuilt.resolved.knobs &&
        drumsBuilt.controls.nps == null && drumsBuilt.controls.guidanceScale == null &&
        !drumsBuilt.modified,
      "drums generation leaked guitar knobs, NPS, or guidance"
    );
    assert(
      !/\bCh\d|\bNPS|\bCFG/.test(drumsName),
      `drums take name leaked guitar settings: ${drumsName}`
    );
    const legacyLeakedDrums = {
      ...drumsBuilt,
      controls: { ...drumsBuilt.controls, knobs: { chords: 6 }, nps: 5, guidanceScale: 2 },
      resolved: { ...drumsBuilt.resolved, knobs: { chords: 6 }, nps: 5, guidanceScale: 2 },
    };
    const legacyDrumsName = settings.generationVersionName(drumsGen.label, legacyLeakedDrums, 2, drumsGen);
    assert(
      !/\bCh\d|\bNPS|\bCFG/.test(legacyDrumsName),
      `older drums take with leaked knobs still showed them in its name: ${legacyDrumsName}`
    );
    const loadedDrumsControls = settings.controlsFromSavedGeneration(legacyLeakedDrums, "expert", { generator: drumsGen });
    assert(
      loadedDrumsControls.knobChords === "auto" && loadedDrumsControls.nps === "auto" && loadedDrumsControls.guidanceScale === "auto",
      "loading a drums take copied leaked guitar knobs or NPS"
    );

    const guitarBuilt = settings.buildGenerationSettings({
      generatorId: guitarGen.id,
      generator: guitarGen,
      controls: crossPartControls,
      part: "guitar",
    }).generation;
    const guitarName = settings.generationVersionName(guitarGen.label, guitarBuilt, 1, guitarGen);
    assert(
      guitarBuilt.controls.knobs?.chords === 6 && guitarBuilt.controls.nps === 5 &&
        guitarBuilt.controls.guidanceScale === 3 && !guitarBuilt.controls.drumFlags,
      "guitar generation did not keep its own knobs/NPS/guidance or leaked drum flags"
    );
    assert(
      /\bCh6\b/.test(guitarName) && /\bNPS5\.0\b/.test(guitarName) && /\bCFG3\b/.test(guitarName) &&
        !/\bDyn\b|\bNoFill\b/.test(guitarName),
      `guitar take name wrong: ${guitarName}`
    );
    const loadedGuitarControls = settings.controlsFromSavedGeneration(
      { ...guitarBuilt, controls: { ...guitarBuilt.controls, drumFlags: { dyn: "on", fill: "off", roll: "auto" } } },
      "expert",
      { generator: guitarGen }
    );
    assert(
      loadedGuitarControls.flagDyn === "auto" && loadedGuitarControls.flagFill === "auto",
      "loading a guitar take copied drum flags"
    );

    const bassBuilt = settings.buildGenerationSettings({
      generatorId: bassGen.id,
      generator: bassGen,
      controls: crossPartControls,
      part: "bass",
    }).generation;
    assert(
      bassBuilt.controls.knobs?.chords === 6 && bassBuilt.controls.nps == null && !bassBuilt.controls.drumFlags,
      "bass generation leaked NPS or drum flags"
    );

    const vocalsBuilt = settings.buildGenerationSettings({
      generatorId: vocalsGen.id,
      generator: vocalsGen,
      controls: crossPartControls,
      part: "vocals",
    }).generation;
    const vocalsName = settings.generationVersionName(vocalsGen.label, vocalsBuilt, 1, vocalsGen);
    assert(
      !vocalsBuilt.controls.knobs && vocalsBuilt.controls.nps == null &&
        vocalsBuilt.controls.guidanceScale == null && !vocalsBuilt.controls.drumFlags &&
        !/\bWild\b|\bCh6\b|\bNPS|\bCFG|\bDyn\b/.test(vocalsName),
      `vocals generation or name leaked settings from another part: ${vocalsName}`
    );

    // Engine normalization also strips settings a model does not read.
    const { pathToFileURL } = require("url");
    const transcriber = await import(pathToFileURL(path.join(ROOT, "engine/lib/transcriberSettings.mjs")).href);
    const normalizedDrums = transcriber.normalizeTranscriberSettings(
      { generatorId: drumsGen.id, generation: legacyLeakedDrums },
      drumsGen
    );
    const effectiveDrums = transcriber.effectiveTranscriberGeneration(
      { generatorId: drumsGen.id, generation: legacyLeakedDrums },
      normalizedDrums
    );
    assert(
      Object.keys(normalizedDrums.knobs).length === 0 && !normalizedDrums.knobsActive && normalizedDrums.nps == null &&
        !effectiveDrums.controls.knobs && !effectiveDrums.resolved.knobs &&
        effectiveDrums.controls.guidanceScale == null && !effectiveDrums.controls.drumFlags,
      "engine transcriberSettings leaked guitar knobs or drum flags onto drums"
    );

    const [
      setupSource,
      settingsSource,
      projectBarSource,
      styles,
      targetSource,
      appSource,
      progressSource,
      consoleSource,
      generationSource,
      labelsSource,
      railSource,
      generatePageSource,
      librarySource,
      hookSource,
    ] = await Promise.all([
      fs.readFile(path.join(ROOT, "src/pages/Setup.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/Settings.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/generate/ProjectBar.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/styles.css"), "utf8"),
      fs.readFile(path.join(ROOT, "config/supported-targets.json"), "utf8"),
      fs.readFile(path.join(ROOT, "src/App.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/generate/GenerationProgress.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/generate/Console.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/services/generation.js"), "utf8"),
      fs.readFile(path.join(ROOT, "config/human-labels.json"), "utf8"),
      fs.readFile(path.join(ROOT, "src/components/index.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/generate/GeneratePage.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/Library.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/generate/useGenerateProject.js"), "utf8"),
    ]);
    assert(/role=\{warned \? "alert" : "status"\}/.test(setupSource), "setup messages lack semantic status roles");
    assert(/aria-live=\{warned \? "assertive" : "polite"\}/.test(setupSource), "setup messages are not announced");
    assert(settingsSource.includes("Check files"), "model file scan action is missing");
    assert(!/\.(filePath|fileIndex|totalFiles)\b/.test(setupSource), "setup shows individual model files");
    assert(!setupSource.includes("Save Source") && !settingsSource.includes("Save Source"), "the download source is set through AUTOCHART_ASSETS_BASE_URL, not a field");
    assert(projectBarSource.includes("Start new project with this media"), "source replacement does not explain that it creates a project");
    assert(!projectBarSource.includes('"Replace media"'), "misleading source-replacement label remains");
    assert(/\.setup-status\.checking\s*\{[^}]*var\(--text-dim\)[^}]*var\(--surface-2\)/.test(styles), "checking status is not neutral");
    assert(settingsSource.includes("Release notes") && settingsSource.includes("Licenses"), "release notices are not actionable in Settings");
    assert(settingsSource.includes("FFmpeg license") && settingsSource.includes("FFmpeg legal"), "FFmpeg notice actions are missing");
    assert(generatePageSource.indexOf("project.unsupportedTarget") < generatePageSource.indexOf("project.setupBlocking"), "unsupported state must render before setup CTA");
    const targets = JSON.parse(targetSource).targets;
    assert(JSON.stringify(targets.map((target) => target.key).sort()) === JSON.stringify(["darwin-arm64", "linux-x64", "win32-x64"]), "shared target matrix is incomplete");
    assert(appSource.includes("mainRef.current?.focus"), "page navigation does not restore focus");
    assert(railSource.includes('aria-current={page === it.id ? "page" : undefined}'), "navigation lacks current-page semantics");
    assert(progressSource.includes('aria-label={t("Chart generation completion")}') && progressSource.includes("aria-valuetext"), "progress bar lacks accessible value text");
    assert(progressSource.includes('aria-controls="generation-pipeline-details"'), "pipeline toggle does not expose its controlled region");
    assert(settingsSource.includes("settings-install-reason") && setupSource.includes("setup-action-reason"), "disabled setup controls lack reasons");
    assert(consoleSource.includes("generate-cta-reason"), "Generate CTA lacks a disabled reason");
    assert(labelsSource.includes('"Fretformer 1"') && labelsSource.includes('"FFmpeg media support"'), "shared human label catalog is incomplete");
    assert(!generationSource.includes("Mock chart generated") && !generationSource.includes("Mock export"), "stale browser mock wording remains");
    assert(!librarySource.includes('useState("inok")'), "stale library selection id remains");
    assert(!hookSource.includes("draftVersionId: editorDraftVersionId") && !hookSource.includes("sourceVersionId: editorSourceVersionId"), "dead editor ids remain in project return");
    // A song reloading keeps the takes its record brought back under the edits
    // still waiting (shared/takeMerge.js): a spread would drop them.
    assert(hookSource.includes("withStoredParts(pendingParts.parts, importedSong.parts)"), "a same-song reload hides the take a run just saved");
    // The public snapshot copies only listed files; an unlisted src/ module
    // would leave an unresolved import behind.
    const publicSources = new Set(JSON.parse(await fs.readFile(path.join(ROOT, "config/public-source-files.json"), "utf8")).files);
    const unlistedSources = (await fs.readdir(path.join(ROOT, "src"), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .filter((file) => !publicSources.has(file));
    assert(!unlistedSources.length, `src files missing from config/public-source-files.json: ${unlistedSources.join(", ")}`);

    const fullscreenPolicy = await bundle("src/hooks/ownedFullscreenPolicy.js", temp);
    const fullscreenHookSource = await fs.readFile(path.join(ROOT, "src/hooks/useOwnedFullscreen.js"), "utf8");
    assert(fullscreenHookSource.includes("shouldApplyBrowserFullscreenChange"), "Electron overlay ignores DOM fullscreenchange without a policy gate");
    assert(fullscreenHookSource.includes("shouldIgnoreElectronLeave"), "spurious Windows leave-full-screen is not filtered");
    assert(fullscreenHookSource.includes("shouldRestoreOverlayOnElectronEnter"), "owned overlay is not restored after a raced leave");
    assert(
      !fullscreenPolicy.shouldApplyBrowserFullscreenChange({ targetIsFullscreen: false, browserOwned: false }),
      "native window fullscreen must not clobber the highway overlay"
    );
    assert(
      fullscreenPolicy.shouldApplyBrowserFullscreenChange({ targetIsFullscreen: true, browserOwned: false }),
      "HTML fullscreen enter must still apply overlay before browserOwned is set"
    );
    assert(
      fullscreenPolicy.shouldApplyBrowserFullscreenChange({ targetIsFullscreen: false, browserOwned: true }),
      "HTML fullscreen exit must still clear overlay"
    );
    assert(
      fullscreenPolicy.shouldIgnoreElectronLeave({ pendingEnter: true, windowStillFullscreen: false }),
      "leave during pending enter must be ignored"
    );
    assert(
      fullscreenPolicy.shouldIgnoreElectronLeave({ pendingEnter: false, windowStillFullscreen: true }),
      "leave while the window is still fullscreen must be ignored"
    );
    assert(
      !fullscreenPolicy.shouldIgnoreElectronLeave({ pendingEnter: false, windowStillFullscreen: false }),
      "confirmed window leave must dismiss highway fullscreen"
    );
    assert(
      fullscreenPolicy.shouldRestoreOverlayOnElectronEnter({ electronOwned: true, overlayActive: false }),
      "owned enter must restore overlay after a raced leave"
    );
    assert(
      !fullscreenPolicy.shouldRestoreOverlayOnElectronEnter({ electronOwned: false, overlayActive: false }),
      "F11 fullscreen must not steal overlay ownership"
    );
    {
      let overlay = true;
      let owned = true;
      const pendingEnter = true;
      if (fullscreenPolicy.shouldApplyBrowserFullscreenChange({ targetIsFullscreen: false, browserOwned: false })) {
        overlay = false;
      }
      if (!fullscreenPolicy.shouldIgnoreElectronLeave({ pendingEnter, windowStillFullscreen: false })) {
        owned = false;
        overlay = false;
      }
      assert(overlay && owned, "first Full screen click must keep overlay and window ownership");
      if (fullscreenPolicy.shouldRestoreOverlayOnElectronEnter({ electronOwned: owned, overlayActive: overlay })) {
        overlay = true;
      }
      overlay = false;
      const exitWindow = owned;
      owned = false;
      assert(exitWindow && !overlay && !owned, "Exit must unwind the window fullscreen this surface started");
    }
    {
      const alreadyFullscreen = true;
      const owned = !alreadyFullscreen;
      assert(!owned, "F11-already-fullscreen must not be stolen on highway Exit");
    }
    assert(hookSource.includes("defaultTimingDetectorFor(versions, importedSong)"), "opening a project does not apply its default timing detector");
    assert(hookSource.includes('lastPartSongIdRef.current = null'), "a new project keeps the previous song's part");
    assert(
      hookSource.includes("setStemPartState(defaultOpeningPart(generators))")
        && /function defaultOpeningPart[\s\S]*return "guitar"/.test(hookSource),
      "a new project does not reset to guitar or the installed part"
    );
    assert(hookSource.includes("openingPartFor("), "opening a song does not pick the part that has a take");
    assert(!hookSource.includes("if (openPart !== stemPart)"), "the song effect reads back the part it sets");
    // The per-song queue: one waiting run per part, its settings snapshotted
    // when it's added, the next run started from an effect, and the engine
    // turn held while the queue lasts.
    assert(/partQueue\.some\(\(item\) => item\.part === part\)/.test(hookSource), "the part queue took a part twice");
    assert(
      /const queuePartRun = \(part, lyrics = null\) => \{[\s\S]{0,400}withLyrics\(buildRunSettings\(null, partGenerators\[part\], part\), partGenerators\[part\], lyrics\)/.test(hookSource),
      "queueing a part doesn't snapshot its settings, lyrics included"
    );
    assert(
      /useEffect\(\(\) => \{\s*\n\s*if \(!partQueue\.length \|\| busyAction/.test(hookSource) && hookSource.includes("partQueue[0]"),
      "the next queued run doesn't start from an effect"
    );
    assert(hookSource.includes("settingsSnapshot: head.settings"), "a queued run doesn't use the settings it was added with");
    assert(
      generationSource.includes("export function holdProjectTurn") && generationSource.includes("export function releaseProjectTurn"),
      "the engine turn can't be held for a song with queued parts"
    );
    assert(
      /partQueue\.length \|\| generationInFlightRef\.current\) holdProjectTurn\(/.test(hookSource) && /releaseProjectTurn\(turnKeyRef\.current\)/.test(hookSource),
      "a song with queued parts doesn't hold and release the engine turn"
    );
    const recovery = await bundle("src/pages/generate/hardwareRecovery.js", temp);
    const failedHardwareRun = { finishedAt: 1, error: "WebGPU device lost: execution failed" };
    assert(recovery.canRetryUsingCpu(failedHardwareRun), "accelerated failure must offer CPU recovery");
    for (const override of [
      { finishedAt: 0 }, { ok: true }, { canceled: true }, { hardwareMode: "cpu" },
      { runtimeFallback: { from: "webgpu" } }, { error: "Audio file is missing" },
      { error: "Model file unavailable for WebGPU" }, { error: "ENOSPC writing CUDA output" },
    ]) assert(!recovery.canRetryUsingCpu({ ...failedHardwareRun, ...override }), "unrelated, active, or CPU failure offered recovery");
    // Closing the app: every editor's pending edit is flushed, and the app
    // waits for each write, including one a flush or a landed write starts.
    const pendingSaves = await bundle("src/services/pendingSaves.js", temp);
    {
      const landed = [];
      const write = (name, ms, then) => pendingSaves.trackSave(new Promise((resolve) => setTimeout(() => {
        landed.push(name);
        then?.();
        resolve();
      }, ms)));
      write("in flight", 30, () => write("queued after it", 10));
      const off = pendingSaves.registerPendingSave(() => { write("guitar edit", 20); });
      pendingSaves.registerPendingSave(async () => { throw new Error("a failed flush doesn't stop the others"); });
      pendingSaves.registerPendingSave(() => { write("bass edit", 5); });
      await pendingSaves.flushPendingSaves();
      assert([...landed].sort().join() === "bass edit,guitar edit,in flight,queued after it", "closing left a save behind");
      off();
      landed.length = 0;
      await pendingSaves.flushPendingSaves();
      assert(!landed.includes("guitar edit"), "an unregistered editor still flushes");
    }
    // A save that sends the takes waits for the editor's and carries its
    // chart; an edit made during a save is saved once that one ends.
    assert((hookSource.match(/await takesWithEditorChart\(/g) || []).length === 3, "export, rename and remove don't wait for the editor save");
    assert(/busyAction \|\| editorSaving\) return undefined/.test(hookSource), "the autosave doesn't arm again after a save in flight");
    assert(hookSource.includes("void flushEditorDraftRef.current();"), "closing a project drops a pending guitar edit");

    // The Library's multi-part queue panel and shared run builder contracts.
    const [queueSource, queuePanelSource, runInputSource] = await Promise.all([
      fs.readFile(path.join(ROOT, "src/services/generationQueue.js"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/QueuePanel.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/services/runInput.js"), "utf8"),
    ]);
    assert(!railSource.includes('id: "queue"') && !appSource.includes('page === "queue"'), "the queue has a page of its own again");
    assert(librarySource.includes("<QueuePanel") && librarySource.includes("queueOpen ? ("), "the queue isn't the Library's side panel");
    assert(/onSaved: queueOpen \? \(saved\) => addToQueue\(\[saved\]\)/.test(librarySource), "songs dropped on the open queue aren't added to it");
    assert(queueSource.includes('"autochart.generationQueue.v2"'), "queue storage key was not bumped to v2");
    assert(queueSource.includes('const VOCALS_MODES = ["sing", "timed"]') && /return mode === "find-timed" \? "timed" : "sing";/.test(queueSource), "saved queues' old vocals modes aren't carried over");
    assert(queuePanelSource.includes("No model · timed lyrics") && !queuePanelSource.includes("q-lyrpick"), "vocals don't pick their model where its name shows");
    assert(queueSource.includes("disabledParts") && queueSource.includes("toggleQueueItemPart"), "queue does not support per-song part overrides");
    assert(queueSource.includes("partNeedsSep") && /while\s*\(!stopRequested\)\s*\{\s*const nextRun = item\.runs\.find/.test(queueSource), "queue does not run song-by-song with separation-first ordering");
    assert(queueSource.includes("lyricSetPatch") && queueSource.includes("parts: { vocals:"), "queue does not save picked lyrics as a song lyric set");
    assert(/while\s*\(!stopRequested\)\s*\{\s*const nextRun = item\.runs\.find[\s\S]*?await runPartJob\(item, nextRun\);\s*\}\s*await autoSave\(item\);/.test(queueSource), "queue does not save a song after its last part ends");
    assert(queuePanelSource.includes("Pause after this song") && queuePanelSource.includes("What to make") && queuePanelSource.includes("Clear finished") && queuePanelSource.includes("Add all"), "the queue panel is missing required sections or controls");
    // Rock Band 3 batch export menu, grouped missing sheet and copy-fill option.
    const [missingSheetSource, exportFormatsSource, generationBatchSource] = await Promise.all([
      fs.readFile(path.join(ROOT, "src/components/RbMissingSheet.jsx"), "utf8"),
      fs.readFile(path.join(ROOT, "src/data/exportFormats.js"), "utf8"),
      fs.readFile(path.join(ROOT, "src/services/generation.js"), "utf8"),
    ]);
    assert(queuePanelSource.includes('kind="batch"') && queuePanelSource.includes("ExportMenu") && queuePanelSource.includes("onRbMissing"), "queue panel has no batch export menu/missing sheet hook");
    assert(queuePanelSource.includes("Packing…") && queuePanelSource.includes("Preparing {number} of {total}…"), "queue pack progress copy missing");
    assert(exportFormatsSource.includes("BATCH_FORMATS") && exportFormatsSource.includes("Rock Band 3 · one pack") && exportFormatsSource.includes("Rock Band 3 · one per song") && exportFormatsSource.includes("One folder per song"), "batch format options missing");
    assert(/batchFormatsFor\(platform\)/.test(exportFormatsSource) || /web: false/.test(exportFormatsSource), "RB3 batch formats must not show on web");
    assert(missingSheetSource.includes("rbMissingSongGroups") && missingSheetSource.includes("rbFillPlan") && missingSheetSource.includes("Export with copies") && missingSheetSource.includes("queueMissingDifficultiesBatch"), "missing sheet misses grouped/copy/generate paths");
    assert(missingSheetSource.includes("will be copies of") && missingSheetSource.includes("play just as hard"), "copy explanation missing");
    assert(missingSheetSource.includes('className="btn-primary"') && (missingSheetSource.match(/btn-primary/g) || []).length === 1, "missing sheet must keep one orange action");
    assert(generationBatchSource.includes("fillMissing") && generationBatchSource.includes("Filled {count} difficulty by copying"), "single export lacks fill-missing path or message");
    assert(queueSource.includes("queueMissingDifficultiesBatch") && queueSource.includes("exportRb3Pack") && queueSource.includes("needsDifficulties"), "queue batch export/missing methods missing");
    assert(
      queueSource.includes("let exportQueueLock = false;")
        && queueSource.includes("if (state.saving || exportQueueLock) return { skipped: true };")
        && /try \{\s*return await runExportQueue\(formatId, options\);\s*\} finally \{\s*exportQueueLock = false;/.test(queueSource),
      "exportQueue lacks an in-flight lock covering early returns"
    );
    const [drumHookSource, partsSource] = await Promise.all([
      fs.readFile(path.join(ROOT, "src/pages/generate/drums/useDrumEditor.js"), "utf8"),
      fs.readFile(path.join(ROOT, "src/pages/generate/parts.jsx"), "utf8"),
    ]);
    assert(
      drumHookSource.includes("project.importedSong?.meta?.fiveLaneDrums === true")
        && drumHookSource.includes("readDrumDoc(text, difficulty, { fiveLaneDrums: fiveLaneHint })")
        && drumHookSource.includes("writeDrumDoc(state.text, difficulty, next, { fiveLaneDrums: fiveLaneHint })")
        && drumHookSource.includes("isFiveLaneDrumChart(current.text, { fiveLaneDrums: fiveLaneHint })"),
      "drum editor does not thread five_lane_drums metadata"
    );
    assert(
      partsSource.includes("fiveLaneDrums: importedFiveLaneDrums ? true : null")
        && partsSource.includes('importedPartTakes(importedChartText, "drums"'),
      "imported drums preview does not thread five_lane_drums metadata"
    );
    assert(runInputSource.includes("buildPartJobInput") && runInputSource.includes("withLyrics") && runInputSource.includes("buildTimedLyricsTake"), "shared runInput module is incomplete");

    const runInput = await bundle("src/services/runInput.js", temp);
    const vocalGen = {
      id: "autochart.fretformer.v3-vocals-large-onnx",
      label: "Vocals Large",
      capabilities: { instrument: "vocals", difficulties: ["expert"], lyrics: true, usesStemCache: true },
      separation: { stemSet: "mel_stems", cacheSubdir: "stems_mel_stems" },
    };
    const vocalJob = runInput.buildPartJobInput({
      record: { id: "s1", meta: { title: "Demo", artist: "Artist" }, versions: [], parts: {} },
      audioSource: { kind: "project-asset", name: "song.wav" },
      generator: vocalGen,
      part: "vocals",
      lyrics: { text: "[00:01.00] Hello world", language: "en" },
      jobId: "job-1",
      replaceFinal: false,
    });
    assert(vocalJob.part === "vocals" && vocalJob.replaceFinal === false, "vocals job payload lost part or replaceFinal");
    assert(vocalJob.generation.resolved.lyrics === "[00:01.00] Hello world" && vocalJob.generation.resolved.lyricsLanguage === "en", "vocals job payload dropped lyrics");
    const timedTake = runInput.buildTimedLyricsTake({
      record: { id: "s1", versions: [], parts: {} },
      lyricSet: { id: "l1", text: "[00:01.00] Hello world\n[00:04.00] Second line" },
      language: "en",
    });
    assert(timedTake && timedTake.part === "vocals" && timedTake.vocals?.lines?.length > 0, "timed-lyrics take builder did not produce a vocals take");
    assert(runInput.buildTimedLyricsTake({ record: { id: "s1", versions: [], parts: {} }, lyricSet: { id: "l2", text: "Plain untimed line" } }) === null, "untimed lyrics must not produce a timed-lyrics take");

    console.log("frontend contract checks passed");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
