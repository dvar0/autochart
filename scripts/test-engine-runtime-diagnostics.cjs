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
const { createGpuUse, isGpuError, isNativeCrash } = require("../electron/gpuFailure.cjs");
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

  // --- which failures get a second try on the CPU ---
  for (const code of [0xc0000005, 0xc0000409, 0x80000003, 0x887a0005, -1073741819, 3, 134]) {
    assert.equal(isNativeCrash(code, null, "win32"), true, `Windows exit ${code} is a crash`);
  }
  for (const code of [0, 1, 0xc0000135, 0xc0000142, 0xc000013a]) {
    assert.equal(isNativeCrash(code, null, "win32"), false, `Windows exit ${code} isn't a crash`);
  }
  for (const code of [134, 139]) assert.equal(isNativeCrash(code, null, "linux"), true);
  for (const code of [0, 1, 3, 137, 143, null]) assert.equal(isNativeCrash(code, null, "linux"), false);
  for (const signal of ["SIGSEGV", "SIGABRT", "SIGTRAP"]) assert.equal(isNativeCrash(null, signal, "darwin"), true);
  for (const signal of ["SIGKILL", "SIGTERM", "SIGINT"]) assert.equal(isNativeCrash(null, signal, "linux"), false);
  for (const message of [
    "transcription failed: WebGPU device lost: out of memory",
    "Device was lost.",
    "failed to call OrtRun(). ERROR_CODE: 1, ERROR_MESSAGE: Non-zero status code returned while running MatMul node.",
    "CUDA failed with error out of memory",
  ]) assert.equal(isGpuError(message), true, message);
  for (const message of [
    "", "audio preparation failed: file is damaged", "The song is too short.",
    "ENOENT: no such file, open 'webgpu failed.onnx'", "WebGPU model download failed",
  ]) assert.equal(isGpuError(message), false, message);
  {
    const use = createGpuUse();
    use.see({ type: "stage", stage: "timing", status: "running", device: "cpu" });
    assert.equal(use.possible, false);
    use.see({ type: "stage", stage: "transcription", status: "running" });
    assert.equal(use.possible, true, "beat finding on the CPU hid a GPU charting step");
    use.see({ type: "stage", stage: "transcription", status: "running", device: "webgpu" });
    use.see({ type: "stage", stage: "transcription", status: "failed" });
    assert.equal(use.possible, true);
    use.see({ type: "runtime_fallback", from: "cuda", to: "cpu" });
    assert.equal(use.possible, true, "charting on WebGPU after CUDA failed counted as a CPU run");
    use.see({ type: "runtime_fallback", from: "webgpu", to: "cpu" });
    assert.equal(use.possible, false, "a run already on the CPU got a second try");
    assert.equal(createGpuUse({ cpuOnly: true }).possible, false);
  }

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
if (mode.startsWith("gpu-")) {
  const fs = require("node:fs");
  const path = require("node:path");
  const job = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--job") + 1], "utf8"));
  const say = (event) => console.log(JSON.stringify(event));
  fs.appendFileSync(process.env.AUTOCHART_TEST_ATTEMPTS, job.hardwareMode + "\\n");
  const cpu = job.hardwareMode === "cpu";
  say({ type: "stage", stage: "transcription", status: "running", device: cpu || mode === "gpu-auto-cpu" ? "cpu" : "webgpu" });
  const finish = (result, code) => {
    fs.writeFileSync(path.join(job.outputDir, "result.json"), JSON.stringify(result));
    process.exitCode = code;
  };
  if (cpu && mode !== "gpu-both") {
    finish({ status: "failed", failedStage: "chart", error: "reached the end on the CPU" }, 0);
  } else if (mode === "gpu-error") {
    say({ type: "error", message: "transcription failed: WebGPU device lost: out of memory" });
    say({ type: "stage", stage: "transcription", status: "failed", message: "WebGPU device lost" });
    finish({ status: "failed", failedStage: "transcription", error: "WebGPU device lost" }, 1);
  } else if (mode === "gpu-plain-error") {
    say({ type: "error", message: "transcription failed: the song is too short" });
    finish({ status: "failed", failedStage: "transcription", error: "the song is too short" }, 1);
  } else if (mode === "gpu-wait") {
    fs.writeFileSync(process.env.AUTOCHART_TEST_ATTEMPTS + ".ready", "");
    setInterval(() => {}, 1000);
  } else {
    process.abort();
  }
} else process.exit(1);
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
    const run = (mode, cacheName, hardwareMode = "cpu", extra = {}) => {
      process.env.AUTOCHART_TEST_RUNTIME_MODE = mode;
      return engineManager.generateChart(context.userDataPath, sender, { ...payload, hardwareMode, ...extra }, {
        settings: { cacheFolder: path.join(root, cacheName), hardwareMode },
      });
    };
    // A run's error, its events and the hardware each engine start was given.
    const attempt = async (mode, hardwareMode, extra) => {
      const attemptsFile = path.join(root, `attempts-${mode}-${hardwareMode}`);
      process.env.AUTOCHART_TEST_ATTEMPTS = attemptsFile;
      eventsSeen.length = 0;
      const error = await run(mode, `cache-${mode}-${hardwareMode}`, hardwareMode, extra).then(() => null, (err) => err);
      return {
        error,
        events: [...eventsSeen],
        attempts: (await fsp.readFile(attemptsFile, "utf8")).trim().split("\n"),
      };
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

    // A run the GPU brings down starts over once on the CPU, and what went
    // wrong on the GPU isn't shown as the run's error.
    for (const mode of ["gpu-crash", "gpu-error"]) {
      const { error, events: seen, attempts } = await attempt(mode, "auto");
      assert.deepEqual(attempts, ["auto", "cpu"], `${mode}: expected one more try, on the CPU`);
      assert.match(error.message, /reached the end on the CPU/, `${mode}: the CPU run's result wasn't used`);
      const fallbacks = seen.filter((event) => event.type === "runtime_fallback");
      assert.equal(fallbacks.length, 1);
      assert.equal(fallbacks[0].restarted, true);
      assert.equal(fallbacks[0].to, "cpu");
      const before = seen.slice(0, seen.indexOf(fallbacks[0]));
      assert.ok(!before.some((event) => event.type === "error" || event.status === "failed"), `${mode}: the GPU's error was shown`);
    }
    {
      const { error, events: seen, attempts } = await attempt("gpu-both", "auto");
      assert.deepEqual(attempts, ["auto", "cpu"], "a run that crashes on the CPU too was tried again");
      assert.match(error.message, /engine-process-cpu\.log/);
      assert.equal(error.gpuFailure, undefined);
      assert.equal(seen.filter((event) => event.type === "error").length, 1);
      const cpuLog = error.message.slice(error.message.indexOf("See ") + 4);
      const gpuLog = await fsp.readFile(path.join(path.dirname(cpuLog), "engine-process.log"), "utf8");
      assert.match(gpuLog, /trying again on the CPU/, "the GPU run's log wasn't kept");
    }
    for (const [mode, hardwareMode] of [["gpu-both", "cpu"], ["gpu-auto-cpu", "auto"], ["gpu-plain-error", "auto"]]) {
      const { error, events: seen, attempts } = await attempt(mode, hardwareMode);
      assert.equal(attempts.length, 1, `${mode} on ${hardwareMode}: shouldn't be tried again`);
      assert.ok(error);
      assert.ok(seen.some((event) => event.type === "error"), `${mode} on ${hardwareMode}: its error wasn't shown`);
      assert.ok(!seen.some((event) => event.type === "runtime_fallback"));
    }
    {
      // Stopping the run ends it, even though its engine dies with it.
      const jobId = "11111111-2222-4333-8444-555555555555";
      const ready = path.join(root, "attempts-gpu-wait-auto.ready");
      const running = attempt("gpu-wait", "auto", { jobId });
      for (let i = 0; i < 200 && !(await fsp.stat(ready).catch(() => null)); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(engineManager.cancelJob(jobId, sender).ok, true);
      const { events: seen, attempts } = await running;
      assert.deepEqual(attempts, ["auto"], "a stopped run was tried again");
      assert.ok(!seen.some((event) => event.type === "runtime_fallback"));
    }

    console.log("engine runtime diagnostics: only DLL-specific native-load failures are classified, localized codes carry the log path, unrelated exits stay untouched, and a run the GPU brings down is tried once more on the CPU");
  } finally {
    if (previousEngine == null) delete process.env.AUTOCHART_ENGINE_PATH;
    else process.env.AUTOCHART_ENGINE_PATH = previousEngine;
    delete process.env.AUTOCHART_TEST_RUNTIME_MODE;
    delete process.env.AUTOCHART_TEST_ATTEMPTS;
    await fsp.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
