#!/usr/bin/env node
// Windows native-load diagnostics: only the specific Visual C++ runtime DLL
// load/init failures are classified; unrelated engine exits keep their normal
// error, and the classified failure carries a code and log path for localized
// UI while usage counts never receive the path or error text.
"use strict";

const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  ENGINE_WINDOWS_VC_RUNTIME,
  WINDOWS_VC_RUNTIME_FAILURE,
  classifyEngineRuntimeError,
} = require("../electron/runtimeDiagnostics.cjs");
const { createGenerationLifecycle } = require("../engine/lib/generationStages.cjs");

async function main() {
  // --- classifier unit cases ---
  assert.equal(classifyEngineRuntimeError({ code: "ERR_DLOPEN_FAILED", message: "The specified module could not be found.\nRequire stack:\n- /app/node_modules/onnxruntime-node/dist/index.js" })?.code, ENGINE_WINDOWS_VC_RUNTIME);
  assert.equal(classifyEngineRuntimeError({ message: "A dynamic link library (DLL) initialization routine failed." })?.code, ENGINE_WINDOWS_VC_RUNTIME);
  assert.equal(classifyEngineRuntimeError({ message: "Error: The procedure entry point ??0?$atomic@H@std@@QEAA@H@Z could not be located in the dynamic link library msvcp140_atomic_wait.dll." })?.code, ENGINE_WINDOWS_VC_RUNTIME);
  assert.equal(classifyEngineRuntimeError({ code: ENGINE_WINDOWS_VC_RUNTIME, message: WINDOWS_VC_RUNTIME_FAILURE })?.code, ENGINE_WINDOWS_VC_RUNTIME);
  assert.equal(classifyEngineRuntimeError({ message: "The specified module could not be found." }, { stderr: "" }), null, "an unrelated missing-module message was blamed on the DLL runtime");
  assert.equal(classifyEngineRuntimeError({ message: "Engine exited with code 1. See /tmp/engine.log" }, { stderr: "Demucs failed: out of memory\n" }), null, "an unrelated exit was blamed on the DLL runtime");
  assert.equal(classifyEngineRuntimeError({ message: "Engine generation failed at audio: file is damaged" }), null);
  assert.equal(classifyEngineRuntimeError(null), null);
  assert.equal(classifyEngineRuntimeError({ message: "A dynamic link library (DLL) initialization routine failed." }, { stderr: "A dynamic link library (DLL) initialization routine failed.\n" })?.code, ENGINE_WINDOWS_VC_RUNTIME);

  // Renderer localization works from the code or, if IPC drops custom props,
  // from the safe English message while still showing the engine log path.
  {
    const errors = await import(pathToFileURL(path.join(__dirname, "..", "src", "lib", "engineErrors.js")).href);
    const i18n = await import(pathToFileURL(path.join(__dirname, "..", "src", "i18n", "index.js")).href);
    const byCode = errors.engineFailureMessage({ code: ENGINE_WINDOWS_VC_RUNTIME, logPath: "C:\\logs\\engine.log" });
    assert.match(byCode, /Microsoft Visual C\+\+ runtime file is missing or failed to load/);
    assert.match(byCode, /C:\\logs\\engine\.log/);
    const byMessage = errors.engineFailureMessage({
      message: `${WINDOWS_VC_RUNTIME_FAILURE} See /tmp/engine-process.log`,
    });
    assert.match(byMessage, /\/tmp\/engine-process\.log/);
    i18n.setLanguagePreference("es");
    const spanish = errors.engineFailureMessage({ code: ENGINE_WINDOWS_VC_RUNTIME, logPath: "/tmp/log" });
    assert.match(spanish, /Microsoft Visual C\+\+ Redistributable \(x64\)/);
    assert.match(spanish, /Registro: \/tmp\/log/);
    i18n.setLanguagePreference("pt-BR");
    const portuguese = errors.engineFailureMessage({ code: ENGINE_WINDOWS_VC_RUNTIME, logPath: "/tmp/log" });
    assert.match(portuguese, /Log: \/tmp\/log/);
    i18n.setLanguagePreference("en");
  }

  // Generation lifecycle events carry the code but never widen their text.
  const events = [];
  const lifecycle = createGenerationLifecycle({ emit: (event) => events.push(event) });
  const err = new Error(WINDOWS_VC_RUNTIME_FAILURE);
  err.code = ENGINE_WINDOWS_VC_RUNTIME;
  lifecycle.fail(err, "transcription");
  assert.equal(events[0].type, "error");
  assert.equal(events[0].code, ENGINE_WINDOWS_VC_RUNTIME);
  assert.match(events[0].message, /transcription failed/);

  // --- engineManager integration with a fake engine child ---
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "autochart-engine-runtime-"));
  const previousEngine = process.env.AUTOCHART_ENGINE_PATH;
  try {
    const engineRoot = path.join(root, "fake-engine");
    await fsp.mkdir(engineRoot, { recursive: true });
    await fsp.writeFile(path.join(engineRoot, "manifest.json"), JSON.stringify({
      schemaVersion: 1,
      engineVersion: "runtime-diagnostics",
      entry: { command: "node", args: ["{engineRoot}/fake-engine.cjs"] },
      generators: [{
        id: "runtime.generator",
        label: "Runtime Generator",
        status: "stable",
        platforms: [process.platform],
        architectures: [process.arch],
        capabilities: { difficulties: ["expert"] },
      }],
    }));
    await fsp.writeFile(path.join(engineRoot, "fake-engine.cjs"), `
const mode = process.env.AUTOCHART_TEST_RUNTIME_MODE || "";
if (mode === "structured") {
  console.log(JSON.stringify({ type: "error", code: "ENGINE_WINDOWS_VC_RUNTIME", message: "Autochart's engine couldn't start because a Microsoft Visual C++ runtime file is missing or failed to load." }));
  process.stderr.write(JSON.stringify({ type: "error", code: "ENGINE_WINDOWS_VC_RUNTIME", message: "Autochart's engine couldn't start because a Microsoft Visual C++ runtime file is missing or failed to load." }) + "\\n");
  process.exit(1);
}
if (mode === "stderr-dll") {
  process.stderr.write("A dynamic link library (DLL) initialization routine failed.\\n");
  process.exit(1);
}
if (mode === "unrelated") {
  process.stderr.write("The specified module could not be found.\\n");
  process.exit(1);
}
process.exit(1);
`);
    const audioPath = path.join(root, "song.ogg");
    await fsp.writeFile(audioPath, "fake-audio-bytes");
    const stat = await fsp.lstat(audioPath);
    process.env.AUTOCHART_ENGINE_PATH = engineRoot;
    const engineManager = require("../electron/engineManager.cjs");
    const context = { userDataPath: path.join(root, "user-data"), projectsFolder: path.join(root, "projects") };
    const eventsSeen = [];
    const sender = { isDestroyed: () => false, send: (_channel, payload) => eventsSeen.push(payload) };
    const payload = {
      generatorId: "runtime.generator",
      audio: {
        path: audioPath,
        name: "song.ogg",
        mime: "audio/ogg",
        size: stat.size,
        lastModified: stat.mtimeMs,
        device: stat.dev,
        inode: stat.ino,
      },
      difficulty: "expert",
      generation: {},
      metadata: { title: "Runtime Test" },
      hardwareMode: "cpu",
    };
    const run = (mode, cacheName) => {
      process.env.AUTOCHART_TEST_RUNTIME_MODE = mode;
      return engineManager.generateChart(context.userDataPath, sender, payload, {
        settings: { cacheFolder: path.join(root, cacheName), hardwareMode: "cpu" },
      });
    };

    for (const mode of ["structured", "stderr-dll"]) {
      let caught = null;
      try {
        await run(mode, `cache-${mode}`);
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, `${mode}: expected engine failure`);
      assert.equal(caught.code, ENGINE_WINDOWS_VC_RUNTIME, `${mode}: missing runtime error code`);
      assert.ok(caught.logPath && path.isAbsolute(caught.logPath), `${mode}: missing log path`);
      assert.match(caught.message, /Microsoft Visual C\+\+ runtime/);
      assert.match(await fsp.readFile(caught.logPath, "utf8"), /dynamic link library|Microsoft Visual C\+\+|ENGINE_WINDOWS_VC_RUNTIME/i);
      const event = eventsSeen.findLast((item) => item.type === "error" && item.code === ENGINE_WINDOWS_VC_RUNTIME);
      assert.ok(event, `${mode}: renderer event did not carry the runtime code`);
      assert.equal(event.logPath, caught.logPath);
      assert.doesNotMatch(event.message, /Require stack|onnxruntime-node|node_modules/);
      assert.ok(event.message.startsWith(WINDOWS_VC_RUNTIME_FAILURE));
    }

    let unrelated = null;
    try {
      await run("unrelated", "cache-unrelated");
    } catch (error) {
      unrelated = error;
    }
    assert.ok(unrelated);
    assert.equal(unrelated.code, undefined, "unrelated engine exit was assigned the DLL runtime code");
    assert.match(unrelated.message, /Engine exited with code 1/);
    assert.doesNotMatch(unrelated.message, /Microsoft Visual C\+\+/);
    const unrelatedEvent = eventsSeen.findLast((item) => item.type === "error" && /Engine exited with code 1/.test(item.message || ""));
    assert.ok(unrelatedEvent);
    assert.equal(unrelatedEvent.code, undefined);

    console.log("engine runtime diagnostics: only DLL-specific native-load failures are classified, localized codes carry the log path, and unrelated exits stay untouched");
  } finally {
    if (previousEngine == null) delete process.env.AUTOCHART_ENGINE_PATH;
    else process.env.AUTOCHART_ENGINE_PATH = previousEngine;
    delete process.env.AUTOCHART_TEST_RUNTIME_MODE;
    await fsp.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
