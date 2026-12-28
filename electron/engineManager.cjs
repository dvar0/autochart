const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const runtimeSelection = require("./runtimeSelection.cjs");
const usageCountsModule = require("./usageCounts.cjs");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const demucsWorkspace = require("./demucsWorkspace.cjs");
const modelManager = require("./modelManager.cjs");
const { isStrictChild } = require("./pathSafety.cjs");
const {
  ensureRealDirectoryTree,
  hashVerifiedFile,
  identityFromStat,
  inspectVerifiedFile,
  openVerifiedFile,
  openVerifiedExclusiveOutput,
  promoteStagedFile,
  readHandle,
  removeVerifiedPath,
  readVerifiedFile,
  sameIdentity,
  verifyExclusiveOutput,
  streamVerifiedToStaging,
  writeVerifiedAtomic,
  fsyncHandle,
} = require("./fileSafety.cjs");
const { mediaCacheUrl } = require("./mediaProtocol.cjs");
const { ENGINE_WINDOWS_VC_RUNTIME, WINDOWS_VC_RUNTIME_FAILURE, classifyEngineRuntimeError } = require("./runtimeDiagnostics.cjs");
const { createGpuUse, isGpuError, isNativeCrash } = require("./gpuFailure.cjs");

const MANIFEST_NAME = "manifest.json";
const CURRENT_PLATFORM = process.platform;
// A separation's stored mel tables (engine/lib/onnx/melTables.mjs MEL_TABLES_FILE).
const MEL_TABLES_FILE = "mel-tables.bin";

function defaultEngineRoot() {
  if (process.env.AUTOCHART_ENGINE_PATH) {
    return path.resolve(process.env.AUTOCHART_ENGINE_PATH);
  }
  return path.resolve(__dirname, "..", "engine");
}

function cacheRoot(userDataPath, settings = {}) {
  return path.join(
    settings.cacheFolder || path.join(userDataPath, "cache"),
    "engine"
  );
}

function jobsRoot(userDataPath, settings = {}) {
  return path.join(settings.cacheFolder || path.join(userDataPath, "generation"), "jobs");
}
async function directoryIdentityState(directory, label) {
  const requested = path.resolve(directory);
  const stat = await fs.lstat(requested);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a real directory.`);
  const canonical = await fs.realpath(requested);
  if (canonical !== requested) throw new Error(`${label} escaped its configured path.`);
  return { path: requested, device: stat.dev, inode: stat.ino };
}

async function assertDirectoryIdentityState(state, label) {
  const current = await directoryIdentityState(state.path, label);
  if (current.device !== state.device || current.inode !== state.inode) {
    throw new Error(`${label} changed during generation.`);
  }
  return current;
}
async function assertJobPathState(state) {
  await assertDirectoryIdentityState(state.cacheParent, "Cache parent");
  await assertDirectoryIdentityState(state.jobs, "Jobs root");
  await assertDirectoryIdentityState(state.jobDir, "Job directory");
  await assertDirectoryIdentityState(state.outputDir, "Job output directory");
}

async function prepareJobPaths(userDataPath, jobId, settings = {}) {
  if (!isValidJobId(String(jobId || ""))) throw new Error("Invalid engine job ID.");
  const jobs = jobsRoot(userDataPath, settings);
  const cacheParent = path.dirname(jobs);
  await ensureRealDirectoryTree(cacheParent, jobs);
  const jobDir = path.join(jobs, jobId);
  try {
    await fs.mkdir(jobDir);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(`Engine job directory already exists: ${jobDir}`);
    }
    throw error;
  }
  const outputDir = path.join(jobDir, "output");
  await ensureRealDirectoryTree(jobDir, outputDir);
  const state = {
    cacheParent: await directoryIdentityState(cacheParent, "Cache parent"),
    jobs: await directoryIdentityState(jobs, "Jobs root"),
    jobDir: await directoryIdentityState(jobDir, "Job directory"),
    outputDir: await directoryIdentityState(outputDir, "Job output directory"),
  };
  return { jobs, jobDir, outputDir, jobPath: path.join(jobDir, "job.json"), state };
}

const RECENT_JOB_EVENTS = new Map();
const MAX_RECENT_EVENTS = 80;
const MAX_RECENT_JOBS = 200;

// Active engine children keyed by jobId. Entries may exist before spawn (so
// cancel during audio caching / job prep can abort before the child starts).
const ACTIVE_JOBS = new Map();
// Cancels that arrived before the job registered (IPC transfer / model scan).
const PENDING_CANCELS = new Map();
const MAX_PENDING_CANCELS = 20;
const TERMINAL_JOBS = new Map();
const TERMINAL_JOB_TTL_MS = 60 * 60 * 1000;
const MAX_TERMINAL_JOBS = 200;
const CANCEL_KILL_ESCALATE_MS = 3000;
const JOB_ID_RE = /^[0-9a-fA-F-]{10,64}$/;

function canceledError() {
  const err = new Error("canceled");
  err.code = "CANCELED";
  return err;
}

function isValidJobId(jobId) {
  return typeof jobId === "string" && JOB_ID_RE.test(jobId);
}

function terminalJobRecord(jobId) {
  const record = TERMINAL_JOBS.get(jobId);
  if (!record) return null;
  if (Date.now() - record.completedAt > TERMINAL_JOB_TTL_MS) {
    TERMINAL_JOBS.delete(jobId);
    return null;
  }
  return record;
}

function rememberTerminalJob(jobId, entry) {
  PENDING_CANCELS.delete(jobId);
  TERMINAL_JOBS.set(jobId, {
    sender: entry?.sender || null,
    completedAt: Date.now(),
  });
  while (TERMINAL_JOBS.size > MAX_TERMINAL_JOBS) {
    const oldest = TERMINAL_JOBS.keys().next().value;
    if (oldest == null) break;
    TERMINAL_JOBS.delete(oldest);
  }
}

// Model removal (Settings) and chart jobs never overlap: removal is refused
// while a job runs (assetInstaller.removeModelPack), and a job doesn't start
// while a removal runs, since it would open files being deleted.
function modelsBeingRemoved() {
  return require("./assetInstaller.cjs").isRemoving();
}

async function waitForModelRemoval() {
  const installer = require("./assetInstaller.cjs");
  while (installer.isRemoving()) await installer.whenRemovalDone();
}

function registerActiveJob(jobId, commandName = "generate", sender = null) {
  const existing = ACTIVE_JOBS.get(jobId);
  if (existing) return existing;
  if (modelsBeingRemoved()) {
    throw new Error("Models are being removed in Settings. Start the chart again when that finishes.");
  }
  const pendingSender = PENDING_CANCELS.get(jobId);
  const pendingCancel = pendingSender != null && (!pendingSender || pendingSender === sender);
  if (pendingCancel) PENDING_CANCELS.delete(jobId);
  const entry = {
    child: null,
    commandName,
    sender,
    canceled: pendingCancel,
    createdAt: Date.now(),
    killTimer: null,
  };
  ACTIVE_JOBS.set(jobId, entry);
  return entry;
}

function deregisterActiveJob(jobId) {
  const entry = ACTIVE_JOBS.get(jobId);
  if (!entry) return;
  if (entry.killTimer) {
    clearTimeout(entry.killTimer);
    entry.killTimer = null;
  }
  ACTIVE_JOBS.delete(jobId);
  rememberTerminalJob(jobId, entry);
}

function isJobCanceled(jobId) {
  return Boolean(ACTIVE_JOBS.get(jobId)?.canceled);
}

function childStillAlive(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

function killActiveChild(entry) {
  const child = entry?.child;
  if (!childStillAlive(child)) return;
  if (process.platform === "win32") {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
  if (entry.killTimer) clearTimeout(entry.killTimer);
  entry.killTimer = setTimeout(() => {
    entry.killTimer = null;
    try {
      if (childStillAlive(entry.child)) entry.child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, CANCEL_KILL_ESCALATE_MS);
  entry.killTimer.unref?.();
}
function cancelJob(jobId, sender = null) {
  const id = String(jobId || "").trim();
  if (!isValidJobId(id)) return { ok: false, status: "idle" };
  const entry = ACTIVE_JOBS.get(id);
  if (entry) {
    if (entry.sender && entry.sender !== sender) return { ok: false, status: "sender-mismatched" };
    entry.canceled = true;
    killActiveChild(entry);
    return { ok: true, jobId: id, status: "canceling" };
  }
  const terminal = terminalJobRecord(id);
  if (terminal) {
    if (terminal.sender && terminal.sender !== sender) return { ok: false, status: "sender-mismatched" };
    return { ok: false, jobId: id, status: "completed" };
  }
  const pendingSender = PENDING_CANCELS.get(id);
  if (pendingSender && pendingSender !== sender) return { ok: false, status: "sender-mismatched" };
  if (PENDING_CANCELS.size >= MAX_PENDING_CANCELS) PENDING_CANCELS.clear();
  PENDING_CANCELS.set(id, sender);
  return { ok: true, jobId: id, status: "canceling" };
}

let transcriberSettingsPromise = null;
function loadTranscriberSettings() {
  transcriberSettingsPromise ||= import("../engine/lib/transcriberSettings.mjs");
  return transcriberSettingsPromise;
}

// Usage-count field helpers (shared/usageFields.js): fixed values only, so a
// failure's own message never reaches them.
let usageFieldsPromise = null;
function loadUsageFields() {
  usageFieldsPromise ||= import("../shared/usageFields.js");
  return usageFieldsPromise;
}

function supportsCurrentPlatform(generator) {
  return runtimeSelection.supportsPlatformAndArchitecture(
    generator,
    CURRENT_PLATFORM,
    process.arch
  );
}

function hardwareDeviceOverrides(settings = {}) {
  const mode = runtimeSelection.effectiveHardwareMode(settings, CURRENT_PLATFORM);
  if (mode === "cpu") {
    return { timingDevice: "cpu", transcriberDevice: "cpu", demucsDevice: "cpu" };
  }
  if (mode === "cuda") {
    return { timingDevice: "auto", transcriberDevice: "cuda", demucsDevice: "cuda" };
  }
  // These ONNX execution providers bypass the retired Python runtime entirely.
  if (mode === "webgpu") {
    return { timingDevice: "webgpu", transcriberDevice: "webgpu", demucsDevice: "webgpu" };
  }
  return {};
}

function platformObject(value, plainObject) {
  const object = plainObject(value);
  const current = plainObject(object[CURRENT_PLATFORM]);
  if (Object.keys(current).length) return current;
  return plainObject(object.default);
}

function generatorForCurrentPlatform(generator, plainObject) {
  const runtime = plainObject(generator?.runtime);
  const devices = plainObject(runtime.devices);
  return {
    ...generator,
    currentPlatform: CURRENT_PLATFORM,
    runtime: {
      ...runtime,
      current: {
        devices: platformObject(devices, plainObject),
      },
    },
  };
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readCacheMetadata(metaPath, expected) {
  let metadataRead;
  try {
    metadataRead = await readVerifiedFile(metaPath, { label: "Cached audio metadata", maxBytes: 64 * 1024 });
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let metadata;
  try {
    metadata = JSON.parse(metadataRead.data.toString("utf8"));
  } catch {
    throw new Error(`Cached audio metadata is unreadable: ${metaPath}`);
  }
  if (
    metadata?.sha256 !== expected.sha256 ||
    path.resolve(String(metadata?.audioPath || "")) !== path.resolve(expected.audioPath) ||
    (expected.originalAudioSha256 && metadata?.originalAudioSha256 !== expected.originalAudioSha256) ||
    (expected.normalizedFrom && metadata?.normalizedFrom !== expected.normalizedFrom) ||
    (expected.sourceTransformKey && metadata?.sourceTransform?.key !== expected.sourceTransformKey)
  ) {
    throw new Error(`Cached audio metadata does not match its audio bytes: ${metaPath}`);
  }
  return metadata;
}

async function writeCacheMetadata(metaPath, metadata, rootDirectory = path.dirname(metaPath)) {
  await writeVerifiedAtomic(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, {
    rootDirectory,
    label: "Cached audio metadata",
  });
}

async function ensureGeneratedCacheFile(destination, bytes, expectedSha, label, rootDirectory = path.dirname(destination)) {
  let cached;
  try {
    cached = await readVerifiedFile(destination, { label: `Cached ${label.toLowerCase()}` });
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (!cached || cached.sha256 !== expectedSha) {
    await writeVerifiedAtomic(destination, bytes, {
      rootDirectory,
      label: `Cached ${label.toLowerCase()}`,
    });
    cached = await readVerifiedFile(destination, { label: `Cached ${label.toLowerCase()}` });
  }
  if (cached.sha256 !== expectedSha) {
    throw new Error(`Cached ${label.toLowerCase()} failed its SHA-256 identity check.`);
  }
}

const DEFAULT_DEMUCS_ID = "demucs_default";
const DEMUCS_STEMS = ["other", "drums", "bass", "vocals"];

function replacePlaceholders(value, vars) {
  return String(value).replace(/\{(engineRoot|jobPath|outputDir|cacheDir)\}/g, (_m, key) => vars[key] || "");
}

async function loadManifest() {
  const engineRoot = defaultEngineRoot();
  const manifestPath = path.join(engineRoot, MANIFEST_NAME);
  if (!(await fileExists(manifestPath))) {
    return {
      available: false,
      engineRoot,
      error: `Engine manifest not found: ${manifestPath}`,
      generators: [],
    };
  }
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const allGenerators = Array.isArray(manifest.generators) ? manifest.generators : [];
  const supportedPlatform = runtimeSelection.isSupportedTarget(CURRENT_PLATFORM, process.arch);
  const { plainObject } = await loadTranscriberSettings();
  const generators = supportedPlatform
    ? allGenerators.filter(supportsCurrentPlatform).map((generator) => generatorForCurrentPlatform(generator, plainObject))
    : [];
  return {
    ...manifest,
    available: true,
    supportedPlatform,
    status: supportedPlatform ? "ready" : "unsupported",
    error: supportedPlatform ? "" : runtimeSelection.unsupportedTargetMessage(CURRENT_PLATFORM, process.arch),
    engineRoot,
    manifestPath,
    platform: CURRENT_PLATFORM,
    arch: process.arch,
    generators,
    allGenerators,
  };
}

function extensionFromAudio(audio) {
  const name = String(audio?.name || "").toLowerCase();
  const ext = path.extname(name);
  if (ext && ext.length <= 8) return ext;
  const mime = String(audio?.mime || "").toLowerCase();
  if (mime.includes("mpeg") || mime.includes("mp3")) return ".mp3";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("flac")) return ".flac";
  if (mime.includes("opus")) return ".opus";
  if (mime.includes("aac")) return ".aac";
  if (mime.includes("aiff") || mime.includes("aif")) return ".aiff";
  return ".ogg";
}

async function cacheAudio(userDataPath, audio, settings = {}) {
  const sourcePath = String(audio?.path || "").trim();
  if (!sourcePath) throw new Error("Audio payload is missing a file path.");
  const expectedIdentity = {};
  for (const key of ["device", "inode", "size", "lastModified"]) {
    if (audio?.[key] != null) expectedIdentity[key] = audio[key];
  }
  const root = cacheRoot(userDataPath, settings);
  const stagingDir = path.join(root, "audio", ".staging");
  const staged = await streamVerifiedToStaging(sourcePath, stagingDir, {
    rootDirectory: root,
    expectedIdentity: Object.keys(expectedIdentity).length ? expectedIdentity : null,
    label: "Selected audio",
  });
  const sha256 = staged.sha256;
  const ext = extensionFromAudio(audio);
  const dir = path.join(root, "audio", sha256.slice(0, 2), sha256);
  const audioPath = path.join(dir, `source${ext}`);
  await ensureRealDirectoryTree(root, dir);
  let stagedTemporary = staged.temporary;
  try {
    let cached = null;
    try {
      cached = await hashVerifiedFile(audioPath, { label: "Cached selected audio" });
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (!cached || cached.sha256 !== sha256) {
      await promoteStagedFile(staged.temporary, audioPath, {
        rootDirectory: root,
        label: "Cached selected audio",
      });
      stagedTemporary = null;
      cached = await hashVerifiedFile(audioPath, { label: "Cached selected audio" });
    }
    if (cached.sha256 !== sha256) throw new Error("Cached selected audio failed its SHA-256 identity check.");

    const metaPath = path.join(dir, "audio.json");
    const metadata = {
      sha256,
      originalName: audio?.name || "audio",
      mime: audio?.mime || "application/octet-stream",
      cachedAt: Date.now(),
      audioPath,
    };
    let existingMetadata = null;
    try {
      const metadataRead = await readVerifiedFile(metaPath, { label: "Cached audio metadata", maxBytes: 64 * 1024 });
      existingMetadata = JSON.parse(metadataRead.data.toString("utf8"));
    } catch (err) {
      if (err?.code !== "ENOENT" && /real regular file/.test(err.message || "")) throw err;
    }
    if (
      !existingMetadata ||
      existingMetadata.sha256 !== sha256 ||
      path.resolve(String(existingMetadata.audioPath || "")) !== path.resolve(audioPath)
    ) {
      await writeVerifiedAtomic(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, {
        rootDirectory: root,
        label: "Cached audio metadata",
      });
    }
    // Subsequent reads target the cache copy, which has its own inode and mtime.
    return { audioPath, sha256, identity: cached.identity };
  } finally {
    if (stagedTemporary) await fs.rm(stagedTemporary, { force: true });
  }
}

function normalizeSourceTransform(value = {}) {
  const rawSeconds = Number(value.leadInSilenceSeconds ?? value.leadInSeconds ?? 0);
  const rawMs = Number(value.leadInSilenceMs ?? Math.round((Number.isFinite(rawSeconds) ? rawSeconds : 0) * 1000));
  const leadInSilenceMs = Number.isFinite(rawMs) && rawMs > 0 ? Math.min(30000, Math.round(rawMs)) : 0;
  const leadInSilenceSeconds = Math.round(leadInSilenceMs) / 1000;
  return {
    kind: leadInSilenceMs > 0 ? "lead-in-silence" : "original",
    leadInSilenceSeconds,
    leadInSilenceMs,
    key: `lead-in:${leadInSilenceMs}`,
    label: leadInSilenceMs > 0 ? `+${leadInSilenceSeconds}s lead-in` : "No lead-in",
  };
}


function stereoizeMonoPcmWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") return null;

  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buffer.length) return null;
    if (id === "fmt ") {
      if (size < 16) return null;
      fmt = {
        start,
        size,
        chunk: Buffer.from(buffer.subarray(start, end)),
        audioFormat: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        byteRate: buffer.readUInt32LE(start + 8),
        blockAlign: buffer.readUInt16LE(start + 12),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = {
        start,
        size,
        chunk: buffer.subarray(start, end),
      };
    }
    offset = end + (size % 2);
  }

  if (!fmt || !data || fmt.channels !== 1) return null;
  if (![1, 3].includes(fmt.audioFormat)) return null;
  const bytesPerSample = fmt.blockAlign / fmt.channels;
  if (!Number.isInteger(bytesPerSample) || bytesPerSample <= 0) return null;
  if (fmt.bitsPerSample && bytesPerSample !== Math.ceil(fmt.bitsPerSample / 8)) return null;
  if (data.size % fmt.blockAlign !== 0) return null;

  const frameCount = data.size / fmt.blockAlign;
  const stereoBlockAlign = bytesPerSample * 2;
  const stereoData = Buffer.alloc(frameCount * stereoBlockAlign);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const sourceStart = frame * bytesPerSample;
    const targetStart = frame * stereoBlockAlign;
    data.chunk.copy(stereoData, targetStart, sourceStart, sourceStart + bytesPerSample);
    data.chunk.copy(stereoData, targetStart + bytesPerSample, sourceStart, sourceStart + bytesPerSample);
  }

  const fmtChunk = Buffer.from(fmt.chunk);
  fmtChunk.writeUInt16LE(2, 2);
  fmtChunk.writeUInt32LE(fmt.sampleRate * stereoBlockAlign, 8);
  fmtChunk.writeUInt16LE(stereoBlockAlign, 12);

  const riffSize = 4 + 8 + fmtChunk.length + 8 + stereoData.length;
  const out = Buffer.alloc(8 + riffSize);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(riffSize, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(fmtChunk.length, 16);
  fmtChunk.copy(out, 20);
  const dataHeader = 20 + fmtChunk.length;
  out.write("data", dataHeader, "ascii");
  out.writeUInt32LE(stereoData.length, dataHeader + 4);
  stereoData.copy(out, dataHeader + 8);
  return out;
}

function pcmWavLooksSilent(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return false;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") return false;

  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buffer.length) return false;
    if (id === "fmt " && size >= 16) {
      fmt = {
        audioFormat: buffer.readUInt16LE(start),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = buffer.subarray(start, end);
    }
    offset = end + (size % 2);
  }

  if (!fmt || !data || data.length === 0) return true;
  if (fmt.audioFormat === 1) {
    if (fmt.bitsPerSample === 8) return data.every((byte) => byte === 128);
    return data.every((byte) => byte === 0);
  }
  if (fmt.audioFormat === 3) {
    const sampleBytes = fmt.bitsPerSample / 8;
    if (sampleBytes !== 4 && sampleBytes !== 8) return false;
    for (let i = 0; i + sampleBytes <= data.length; i += sampleBytes) {
      const sample = sampleBytes === 4 ? data.readFloatLE(i) : data.readDoubleLE(i);
      if (Number.isFinite(sample) && Math.abs(sample) > 1e-8) return false;
    }
    return true;
  }
  return false;
}

async function normalizeAnalysisAudio(userDataPath, cachedAudio, settings = {}) {
  if (path.extname(cachedAudio.audioPath).toLowerCase() !== ".wav") return cachedAudio;

  const input = (await readVerifiedFile(cachedAudio.audioPath, {
    expectedIdentity: cachedAudio.identity || null,
    label: "Cached selected audio",
  })).data;
  if (pcmWavLooksSilent(input)) {
    throw new Error("Selected audio appears to be silent. Choose a WAV, MP3, FLAC, or video file with audible audio and try again.");
  }

  const stereo = stereoizeMonoPcmWav(input);
  if (!stereo) return cachedAudio;
  const root = cacheRoot(userDataPath, settings);
  const variantDir = path.join(
    root,
    "audio-variants",
    cachedAudio.sha256.slice(0, 2),
    cachedAudio.sha256,
    "mono-wav-stereo"
  );
  const audioPath = path.join(variantDir, "source.wav");
  const metaPath = path.join(variantDir, "audio.json");
  await ensureRealDirectoryTree(root, variantDir);
  const sha256 = crypto.createHash("sha256").update(stereo).digest("hex");
  await ensureGeneratedCacheFile(audioPath, stereo, sha256, "normalized audio", root);
  const metadata = {
    sha256,
    originalAudioSha256: cachedAudio.sha256,
    mime: "audio/wav",
    audioPath,
    normalizedFrom: "mono-pcm-wav",
    cachedAt: Date.now(),
  };
  const existingMetadata = await readCacheMetadata(metaPath, {
    sha256,
    audioPath,
    originalAudioSha256: cachedAudio.sha256,
    normalizedFrom: "mono-pcm-wav",
  });
  if (!existingMetadata) await writeCacheMetadata(metaPath, metadata, root);
  return {
    audioPath,
    sha256,
    identity: cachedAudio.identity,
    originalAudioSha256: cachedAudio.sha256,
  };
}

function runFfmpeg(args) {
  const bin = resolveFfmpegPath();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      if (err.code === "ENOENT") reject(new Error("ffmpeg is required to add lead-in silence. Install ffmpeg or turn lead-in silence off."));
      else reject(err);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg lead-in audio transform failed.${stderr ? ` ${stderr.trim()}` : ""}`));
    });
  });
}

function sourceChartTextFromPayload(payload = {}) {
  const text = payload?.sourceChart?.text ?? payload?.sourceChartText ?? "";
  return typeof text === "string" ? text : "";
}

async function writeSourceChartForJob(jobDir, payload = {}, textValue) {
  const text = sourceChartTextFromPayload(payload);
  if (!text.trim()) return null;
  const sourceDir = path.join(jobDir, "source_chart");
  const chartPath = path.join(sourceDir, "notes.chart");
  await ensureRealDirectoryTree(jobDir, sourceDir);
  await writeVerifiedAtomic(chartPath, text, { rootDirectory: jobDir, label: "Source chart" });
  return {
    path: chartPath,
    sha256: crypto.createHash("sha256").update(text).digest("hex"),
    versionId: textValue(payload.sourceChart?.versionId, ""),
    name: textValue(payload.sourceChart?.name, "Imported Clone Hero"),
  };
}

async function applySourceTransform(userDataPath, cachedAudio, transform, settings = {}) {
  if (!transform.leadInSilenceMs) {
    return {
      ...(await normalizeAnalysisAudio(userDataPath, cachedAudio, settings)),
      sourceTransform: transform,
      originalAudioSha256: cachedAudio.sha256,
    };
  }

  const root = cacheRoot(userDataPath, settings);
  const variantDir = path.join(
    root,
    "audio-variants",
    cachedAudio.sha256.slice(0, 2),
    cachedAudio.sha256,
    `lead-in-${transform.leadInSilenceMs}`
  );
  const audioPath = path.join(variantDir, "source.flac");
  const metaPath = path.join(variantDir, "audio.json");
  await ensureRealDirectoryTree(root, variantDir);
  let existingVariant;
  try {
    existingVariant = await readVerifiedFile(audioPath, { label: "Lead-in analysis audio" });
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (!existingVariant) {
    const tmp = path.join(variantDir, `source.tmp-${process.pid}-${crypto.randomUUID()}.flac`);
    try {
      await runFfmpeg([
        "-y",
        "-hide_banner",
        "-i",
        cachedAudio.audioPath,
        "-filter_complex",
        `anullsrc=channel_layout=stereo:sample_rate=48000:d=${transform.leadInSilenceSeconds}[s];[0:a]aresample=48000,asetpts=PTS-STARTPTS[a];[s][a]concat=n=2:v=0:a=1[out]`,
        "-map",
        "[out]",
        "-c:a",
        "flac",
        "-compression_level",
        "8",
        tmp,
      ]);
      const generated = await readVerifiedFile(tmp, { label: "Generated lead-in analysis audio" });
      await writeVerifiedAtomic(audioPath, generated.data, {
        rootDirectory: root,
        label: "Lead-in analysis audio",
      });
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }
  const verifiedAudio = await readVerifiedFile(audioPath, { label: "Lead-in analysis audio" });
  const sha256 = verifiedAudio.sha256;
  const metadata = {
    sha256,
    originalAudioSha256: cachedAudio.sha256,
    mime: "audio/flac",
    audioPath,
    sourceTransform: transform,
    cachedAt: Date.now(),
  };
  const existingMetadata = await readCacheMetadata(metaPath, {
    sha256,
    audioPath,
    originalAudioSha256: cachedAudio.sha256,
    sourceTransformKey: transform.key,
  });
  if (!existingMetadata) await writeCacheMetadata(metaPath, metadata, root);
  return {
    audioPath,
    sha256,
    identity: cachedAudio.identity,
    originalAudioSha256: cachedAudio.sha256,
    sourceTransform: transform,
  };
}

async function cacheAnalysisAudio(userDataPath, audio, sourceTransform, settings = {}) {
  const cachedAudio = await cacheAudio(userDataPath, audio, settings);
  return applySourceTransform(
    userDataPath,
    cachedAudio,
    normalizeSourceTransform(sourceTransform),
    settings
  );
}

function sourceTransformFromPayload(payload = {}) {
  return (
    payload.sourceTransform ||
    payload.generation?.sourceTransform ||
    payload.generation?.resolved ||
    payload.generation?.controls ||
    {}
  );
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function sendJobEvent(sender, jobId, event) {
  const payload = { jobId, ...event, updatedAt: Date.now() };
  const current = RECENT_JOB_EVENTS.get(jobId) || { events: [] };
  const events = [...current.events, payload].slice(-MAX_RECENT_EVENTS);
  RECENT_JOB_EVENTS.set(jobId, {
    ...current,
    ...payload,
    events,
  });
  if (RECENT_JOB_EVENTS.size > MAX_RECENT_JOBS) {
    const [oldestJobId] = [...RECENT_JOB_EVENTS.entries()].sort(
      (a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0)
    )[0] || [];
    if (oldestJobId) RECENT_JOB_EVENTS.delete(oldestJobId);
  }
  if (!sender || sender.isDestroyed?.()) return;
  sender.send("engine:jobEvent", payload);
}

// ONNX WebGPU needs a standalone Node process; ELECTRON_RUN_AS_NODE cannot
// enumerate a GPU adapter. Release builds place a target-specific Node binary
// beside the app so a clean machine does not depend on a system installation.
function bundledNodeBinary() {
  if (!process.resourcesPath) return "";
  const executable = CURRENT_PLATFORM === "win32" ? "node.exe" : "node";
  const candidate = path.join(process.resourcesPath, "node-runtime", executable);
  return fsSync.existsSync(candidate) ? candidate : "";
}

let cachedRealNode; // undefined = not looked up yet, string|null after
function findRealNodeBinary() {
  if (cachedRealNode !== undefined) return cachedRealNode;
  cachedRealNode = null;
  const explicit = process.env.AUTOCHART_NODE_BIN;
  if (explicit && fsSync.existsSync(explicit)) {
    cachedRealNode = explicit;
    return cachedRealNode;
  }
  const bundled = bundledNodeBinary();
  if (bundled) {
    cachedRealNode = bundled;
    return cachedRealNode;
  }
  if (!process.versions?.electron) {
    cachedRealNode = process.execPath;
    return cachedRealNode;
  }
  try {
    const which = process.platform === "win32" ? "where" : "which";
    const out = spawnSync(which, ["node"], { encoding: "utf8" });
    if (out.status === 0 && out.stdout) {
      const first = out.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fsSync.existsSync(first)) cachedRealNode = first;
    }
  } catch {
    /* ignore — fall through to common-location probe */
  }
  if (!cachedRealNode) {
    // Apps launched from Finder/Explorer inherit a sanitized PATH that excludes
    // Homebrew, nvm, and Program Files\nodejs, so `which node` often returns
    // nothing even when a real node is installed. Probe the well-known
    // absolute install locations before giving up and dropping WebGPU.
    const wellKnown = CURRENT_PLATFORM === "win32"
      ? [
        path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"),
        path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "nodejs", "node.exe"),
      ]
      : [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
      ];
    for (const candidate of wellKnown) {
      if (candidate && fsSync.existsSync(candidate)) {
        cachedRealNode = candidate;
        break;
      }
    }
  }
  return cachedRealNode;
}

const ELECTRON_NODE_CPU_FALLBACK_REASON =
  "WebGPU acceleration is unavailable because Electron-run-as-Node cannot initialize Dawn; using CPU.";

function resolveEntryProcess(command) {
  if (command === "node" && process.versions?.electron && process.execPath) {
    const realNode = findRealNodeBinary();
    if (realNode && path.resolve(realNode) !== path.resolve(process.execPath)) {
      return { command: realNode, env: {}, cpuOnly: false, fallbackReason: "" };
    }
    return {
      command: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      cpuOnly: true,
      fallbackReason: ELECTRON_NODE_CPU_FALLBACK_REASON,
    };
  }
  return { command, env: {}, cpuOnly: false, fallbackReason: "" };
}
function rewriteJobForCpu(job, reason) {
  const requestedHardwareMode = String(
    job.requestedHardwareMode || job.hardwareMode || job.transcriberDevice || job.demucsDevice || "auto"
  ).trim().toLowerCase() || "auto";
  return {
    ...job,
    requestedHardwareMode,
    hardwareMode: "cpu",
    transcriberDevice: "cpu",
    demucsDevice: "cpu",
    timingDevice: "cpu",
    hardwareFallback: {
      from: requestedHardwareMode,
      to: "cpu",
      reason,
    },
  };
}

function pushExistingDir(dirs, value) {
  const raw = String(value || "").trim();
  if (!raw) return;
  const resolved = path.resolve(raw);
  if (!dirs.includes(resolved) && fsSync.existsSync(resolved)) dirs.push(resolved);
}

function engineLibraryPathDirs() {
  if (CURRENT_PLATFORM !== "linux") return [];
  const dirs = [];
  pushExistingDir(dirs, process.env.AUTOCHART_CUDNN_LIB_DIR);
  pushExistingDir(dirs, "/opt/cuda/lib64");
  pushExistingDir(dirs, "/usr/local/cuda/lib64");
  pushExistingDir(dirs, "/usr/local/cuda/targets/x86_64-linux/lib");
  return dirs;
}
function engineProcessEnv(manifest, job, entryEnv) {
  const env = {
    ...process.env,
    ...entryEnv,
    AUTOCHART_ENGINE_ROOT: manifest.engineRoot,
    AUTOCHART_JOB_ID: job.jobId,
  };
  if (!entryEnv?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  // The engine child process resolves ffmpeg via AUTOCHART_FFMPEG_PATH first.
  if (!env.AUTOCHART_FFMPEG_PATH) {
    const ffmpegBin = resolveFfmpegPath();
    if (ffmpegBin && ffmpegBin !== "ffmpeg") env.AUTOCHART_FFMPEG_PATH = ffmpegBin;
  }
  const libraryDirs = engineLibraryPathDirs();
  if (libraryDirs.length) {
    env.LD_LIBRARY_PATH = [...libraryDirs, env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter);
  }
  return env;
}

// One engine run. When the GPU brings it down, the run starts over once on the
// CPU; the steps it had finished come from the cache.
async function runEngineProcess(options) {
  try {
    return await runEngineChild(options);
  } catch (error) {
    if (!error?.gpuFailure) throw error;
    const { sender, job, jobPath, onForward } = options;
    const cpuJob = rewriteJobForCpu(job, error.message);
    await writeVerifiedAtomic(jobPath, `${JSON.stringify(cpuJob, null, 2)}\n`, {
      rootDirectory: path.dirname(jobPath),
      label: "Engine job",
    });
    if (!isJobCanceled(job.jobId)) {
      const event = {
        type: "runtime_fallback",
        from: cpuJob.requestedHardwareMode,
        to: "cpu",
        reason: error.message,
        restarted: true,
      };
      sendJobEvent(sender, job.jobId, event);
      onForward?.(event);
    }
    // The first log stays: it's the one that shows what the GPU did.
    return runEngineChild({ ...options, job: cpuJob, logName: "engine-process-cpu.log" });
  }
}

async function runEngineChild({ sender, manifest, job, jobPath, commandName = "generate", pathState = null, onForward = null, logName = "engine-process.log" }) {
  const parentOwnsActiveJob = ACTIVE_JOBS.has(job.jobId);
  const active = registerActiveJob(job.jobId, commandName, sender);
  const releaseChildOwnership = () => {
    if (!parentOwnsActiveJob) deregisterActiveJob(job.jobId);
  };
  if (active.canceled) {
    sendJobEvent(sender, job.jobId, { type: "canceled" });
    releaseChildOwnership();
    throw canceledError();
  }

  const entry = manifest.entry || {};
  const vars = {
    engineRoot: manifest.engineRoot,
    jobPath,
    outputDir: job.outputDir,
    cacheDir: job.cacheDir,
  };
  const rawCommand = replacePlaceholders(entry.command || "node", vars);
  const entryProcess = resolveEntryProcess(rawCommand);
  const effectiveJob = entryProcess.cpuOnly
    ? rewriteJobForCpu(job, entryProcess.fallbackReason)
    : job;
  if (entryProcess.cpuOnly) {
    await writeVerifiedAtomic(jobPath, `${JSON.stringify(effectiveJob, null, 2)}\n`, {
      rootDirectory: path.dirname(jobPath),
      label: "Engine job",
    });
    sendJobEvent(sender, job.jobId, {
      type: "runtime_fallback",
      from: effectiveJob.requestedHardwareMode,
      to: "cpu",
      reason: entryProcess.fallbackReason,
    });
  }
  const entryArgs = Array.isArray(entry.args) ? entry.args : [];
  const args = [
    ...entryArgs.map((arg) => replacePlaceholders(arg, vars)),
    commandName,
    "--job",
    jobPath,
  ];
  const processLog = path.join(effectiveJob.outputDir, logName);

  if (active.canceled) {
    sendJobEvent(sender, job.jobId, { type: "canceled" });
    releaseChildOwnership();
    throw canceledError();
  }
  if (pathState) await assertDirectoryIdentityState(pathState.outputDir, "Job output directory");
  let logOutput;
  try {
    logOutput = await openVerifiedExclusiveOutput(processLog, {
      rootDirectory: effectiveJob.outputDir,
      label: "Engine process log",
    });
  } catch (error) {
    releaseChildOwnership();
    throw error;
  }

  if (active.canceled) {
    sendJobEvent(sender, job.jobId, { type: "canceled" });
    releaseChildOwnership();
    await logOutput.handle.close().catch(() => {});
    await removeVerifiedPath(logOutput.path, {
      rootDirectory: logOutput.root,
      rootIdentity: logOutput.rootIdentity,
      parentDirectory: logOutput.parent,
      parentIdentity: logOutput.parentIdentity,
      identity: logOutput.identity,
    });
    throw canceledError();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let logWriteError = null;
    let logQueue = Promise.resolve();
    const appendLog = (chunk) => {
      const data = Buffer.from(chunk);
      logQueue = logQueue
        .then(() => logOutput.handle.write(data))
        .catch((error) => {
          logWriteError ||= error;
        });
    };
    const finishLog = async () => {
      let validationError = null;
      try {
        await logQueue;
        if (logWriteError) throw logWriteError;
        await verifyExclusiveOutput(logOutput, "Engine process log");
        if (pathState) await assertDirectoryIdentityState(pathState.outputDir, "Job output directory");
        await fsyncHandle(logOutput.handle);
      } catch (error) {
        validationError = error;
      } finally {
        await logOutput.handle.close().catch(() => {});
        logOutput = null;
      }
      if (validationError) throw validationError;
    };
    const settle = async (finalize) => {
      if (settled) return;
      settled = true;
      try {
        await finishLog();
      } catch (error) {
        reject(error);
        return;
      }
      finalize();
    };
    let child;
    try {
      child = spawn(entryProcess.command, args, {
        cwd: manifest.engineRoot,
        env: engineProcessEnv(manifest, effectiveJob, entryProcess.env),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      releaseChildOwnership();
      settle(() => reject(error));
      return;
    }
    active.child = child;
    if (active.canceled) killActiveChild(active);
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let stderrTail = "";
    let runtimeFailureEvent = null;
    // The engine said its run is over (result written). Native teardown at
    // exit (WebGPU) can still crash after that; the result stands, and the
    // caller checks result.json either way.
    let finished = false;
    const gpuUse = createGpuUse({ cpuOnly: effectiveJob.hardwareMode === "cpu" });
    // From the first error on, events wait until the process ends: if the run
    // starts over on the CPU, that error isn't the run's.
    let gpuError = "";
    let held = null;
    const send = (event) => {
      sendJobEvent(sender, job.jobId, event);
      onForward?.(event);
    };
    const releaseHeld = () => {
      const events = held || [];
      held = null;
      events.forEach(send);
    };
    const forward = (event) => {
      gpuUse.see(event);
      if (event?.type === "stage" && event.stage === "done" && event.status === "completed") finished = true;
      let forwarded = event;
      if (event?.type === "error") {
        const runtimeFailure = classifyEngineRuntimeError(
          { code: event.code, message: event.message },
          { stderr: "" }
        );
        if (runtimeFailure) {
          runtimeFailureEvent = {
            code: runtimeFailure.code,
            stage: event.stage || "engine-process",
            message: WINDOWS_VC_RUNTIME_FAILURE,
            logPath: processLog,
          };
          forwarded = { ...event, ...runtimeFailureEvent };
        } else if (gpuUse.possible && isGpuError(event.message)) {
          gpuError ||= String(event.message);
          held ||= [];
        }
      }
      if (held) held.push(forwarded);
      else send(forwarded);
    };

    child.stdout.on("data", (chunk) => {
      appendLog(chunk);
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        forward(parseJsonLine(line) || { type: "log", stream: "stdout", message: line });
      }
    });

    child.stderr.on("data", (chunk) => {
      appendLog(chunk);
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-65536);
      stderrBuffer += text;
      const lines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = lines.pop() || "";
      for (const raw of lines) {
        const line = raw.trim();
        if (line) sendJobEvent(sender, job.jobId, { type: "log", stream: "stderr", message: line });
      }
    });

    child.on("error", (err) => {
      const wasCanceled = active.canceled;
      releaseChildOwnership();
      if (wasCanceled) {
        settle(() => reject(canceledError()));
        return;
      }
      sendJobEvent(sender, job.jobId, {
        type: "error",
        stage: "engine-process",
        message: err.message || "Engine process failed to start.",
      });
      settle(() => reject(err));
    });
    child.on("close", (code, signal) => {
      const wasCanceled = active.canceled;
      releaseChildOwnership();
      if (stdoutBuffer.trim()) {
        forward(parseJsonLine(stdoutBuffer.trim()) || { type: "log", stream: "stdout", message: stdoutBuffer.trim() });
      }
      if (stderrBuffer.trim()) {
        sendJobEvent(sender, job.jobId, { type: "log", stream: "stderr", message: stderrBuffer.trim() });
      }
      if (wasCanceled) {
        settle(() => reject(canceledError()));
        return;
      }
      if (code === 0) {
        releaseHeld();
        settle(resolve);
      } else if (finished) {
        releaseHeld();
        const how = signal ? `was stopped by ${signal}` : `exited with code ${code}`;
        appendLog(`engine: the process ${how} after finishing; its result stands\n`);
        sendJobEvent(sender, job.jobId, { type: "log", stream: "stderr", message: `engine: the process ${how} after finishing; its result stands` });
        settle(resolve);
      } else {
        const runtimeFailure = runtimeFailureEvent
          ? { code: runtimeFailureEvent.code }
          : classifyEngineRuntimeError(
              { message: runtimeFailureEvent?.message || "" },
              { stderr: stderrTail }
            );
        const crashed = isNativeCrash(code, signal);
        if (!runtimeFailure && gpuUse.possible && (crashed || gpuError)) {
          const how = signal ? `was stopped by ${signal}` : `exited with code ${code}`;
          const err = new Error(crashed ? `Engine ${how}` : gpuError.split("\n")[0]);
          err.gpuFailure = true;
          appendLog(`engine: the GPU run failed (the process ${how}); trying again on the CPU\n`);
          settle(() => reject(err));
          return;
        }
        releaseHeld();
        if (runtimeFailure) {
          const err = new Error(`${WINDOWS_VC_RUNTIME_FAILURE} See ${processLog}`);
          err.code = runtimeFailure.code || ENGINE_WINDOWS_VC_RUNTIME;
          err.logPath = processLog;
          err.stage = "engine-process";
          sendJobEvent(sender, job.jobId, {
            type: "error",
            stage: "engine-process",
            code: err.code,
            logPath: processLog,
            message: err.message,
          });
          settle(() => reject(err));
          return;
        }
        const err = new Error(`Engine ${signal ? `was stopped by ${signal}` : `exited with code ${code}`}. See ${processLog}`);
        sendJobEvent(sender, job.jobId, {
          type: "error",
          stage: "engine-process",
          message: err.message,
        });
        settle(() => reject(err));
      }
    });
  });
}


async function demucsWorkspaceForId(userDataPath, audioSha256, separationId, settings = {}) {
  return demucsWorkspace.resolveDemucsWorkspace(
    cacheRoot(userDataPath, settings),
    audioSha256,
    separationId
  );
}

// The stem sets a separation workspace can hold. v1's htdemucs stems are found
// by searching the whole workspace (which also covers older layouts); a
// generator with its own separation model keeps its stems under
// generator.separation.cacheSubdir, which the v1 search skips.
const DEFAULT_STEM_SET = Object.freeze({ id: "htdemucs", cacheSubdir: "", stems: DEMUCS_STEMS });

function stemSetForGenerator(generator, plainObject) {
  const separation = plainObject(generator?.separation);
  const cacheSubdir = String(separation.cacheSubdir || "").trim();
  if (!cacheSubdir) return DEFAULT_STEM_SET;
  if (!/^stems_[a-z0-9_]{1,48}$/.test(cacheSubdir)) {
    throw new Error(`Generator ${generator?.id || "unknown"} has an invalid stem cache directory: ${cacheSubdir}`);
  }
  const stems = Array.isArray(separation.stems) && separation.stems.length
    ? separation.stems.map(String)
    : DEMUCS_STEMS;
  return { id: String(separation.stemSet || cacheSubdir), cacheSubdir, stems };
}

function manifestStemSets(manifest, plainObject) {
  const sets = new Map([[DEFAULT_STEM_SET.id, DEFAULT_STEM_SET]]);
  for (const generator of Array.isArray(manifest?.generators) ? manifest.generators : []) {
    const stemSet = stemSetForGenerator(generator, plainObject);
    if (!sets.has(stemSet.id)) sets.set(stemSet.id, stemSet);
  }
  return [...sets.values()];
}

async function findDemucsStemDir(workspace, stemSet = DEFAULT_STEM_SET, skipDirNames = []) {
  const root = stemSet.cacheSubdir ? path.join(path.resolve(workspace), stemSet.cacheSubdir) : path.resolve(workspace);
  const skip = new Set(skipDirNames);
  const queue = [root];
  while (queue.length) {
    const dir = queue.shift();
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase()));
    const hasAllStems = stemSet.stems.every((stem) =>
      ["flac", "wav"].some((ext) => names.has(`${stem}.${ext}`))
    );
    // A separation is usually kept as its mel tables alone (the stems are deleted).
    if (hasAllStems || names.has(MEL_TABLES_FILE)) return dir;
    for (const entry of entries) {
      if (entry.isDirectory() && !skip.has(entry.name)) queue.push(path.join(dir, entry.name));
    }
  }
  return null;
}

// Every stem set present in a separation workspace. `stems`/`stemDir` stay
// v1's htdemucs set so existing projects and callers read what they always did.
async function separationStemSets(workspace, manifest) {
  const { plainObject } = await loadTranscriberSettings();
  const sets = manifestStemSets(manifest, plainObject);
  const otherSubdirs = sets.map((set) => set.cacheSubdir).filter(Boolean);
  const stemSets = {};
  for (const stemSet of sets) {
    const stemDir = await findDemucsStemDir(workspace, stemSet, stemSet.cacheSubdir ? [] : otherSubdirs);
    const stems = await demucsStemMap(stemDir, stemSet.stems);
    const melTables = await melTablesFile(stemDir);
    if (Object.keys(stems).length || melTables) {
      stemSets[stemSet.id] = { stemDir, stems, ...(melTables ? { melTables } : {}) };
    }
  }
  const v1 = stemSets[DEFAULT_STEM_SET.id] || null;
  return { stemDir: v1?.stemDir || null, stems: v1?.stems || {}, stemSets };
}

async function melTablesFile(stemDir) {
  if (!stemDir) return null;
  try {
    const read = await inspectVerifiedFile(path.join(stemDir, MEL_TABLES_FILE), { label: "Stem mel tables" });
    return { path: read.path, identity: read.identity };
  } catch {
    return null;
  }
}

async function demucsStemMap(stemDir, stemNames = DEMUCS_STEMS) {
  if (!stemDir) return {};
  const stems = {};
  for (const stem of stemNames) {
    for (const ext of ["flac", "wav"]) {
      const stemPath = path.join(stemDir, `${stem}.${ext}`);
      try {
        const read = await inspectVerifiedFile(stemPath, {
          label: `Demucs ${stem} stem`,
        });
        stems[stem] = {
          path: read.path,
          identity: read.identity,
          format: ext,
          mime: ext === "flac" ? "audio/flac" : "audio/wav",
        };
        break;
      } catch (err) {
        if (err?.code !== "ENOENT") {
          // Missing or unsafe stems are not cache hits.
        }
      }
    }
  }
  return stems;
}
async function readContainedOutputFile(outputDir, filePath, label, maxBytes = 64 * 1024 * 1024, expectedState = null) {
  const root = expectedState
    ? (await assertDirectoryIdentityState(expectedState.outputDir, "Job output directory")).path
    : (await directoryIdentityState(outputDir, "Job output directory")).path;
  const candidate = path.resolve(String(filePath || ""));
  if (!isStrictChild(root, candidate)) {
    throw new Error(`${label} is outside the job output directory.`);
  }
  await ensureRealDirectoryTree(root, path.dirname(candidate));
  return readVerifiedFile(candidate, { label, maxBytes });
}

const INPAINT_DIFFICULTIES = new Set(["expert", "hard", "medium", "easy"]);

// Inpaint's request, checked before it reaches the engine.
function inpaintRequest(value, generator, plainObject) {
  if (!generator.capabilities?.inpaint) throw new Error(`${generator.label} can't regenerate part of a chart.`);
  const request = plainObject(value);
  const chartText = typeof request.chartText === "string" ? request.chartText : "";
  if (!chartText || chartText.length > 32 * 1024 * 1024) throw new Error("Inpaint needs the take's chart.");
  const regions = (Array.isArray(request.regions) ? request.regions : []).slice(0, 512).map((region) => ({
    startTick: Math.trunc(Number(region?.startTick)),
    endTick: Math.trunc(Number(region?.endTick)),
  })).filter((region) => Number.isSafeInteger(region.startTick) && Number.isSafeInteger(region.endTick) && region.startTick >= 0 && region.endTick > region.startTick);
  if (!regions.length) throw new Error("Pick bars to regenerate.");
  // Style knobs as on Generate: a 0..6 bin, or left out for auto.
  const knobs = {};
  const knobNames = Array.isArray(generator.capabilities?.descriptorKnobs) ? generator.capabilities.descriptorKnobs : [];
  for (const name of knobNames) {
    const value = plainObject(request.knobs)[name];
    if (Number.isInteger(value) && value >= 0 && value <= 6) knobs[name] = value;
  }
  const tries = Math.trunc(Number(request.tries));
  const seed = Math.trunc(Number(request.seed));
  return {
    chartText,
    difficulty: INPAINT_DIFFICULTIES.has(request.difficulty) ? request.difficulty : "expert",
    regions,
    knobs,
    // the take was written with its cymbals swapped
    ...(request.swapCymbals === true ? { swapCymbals: true } : {}),
    tries: Number.isSafeInteger(tries) ? Math.max(1, Math.min(8, tries)) : 1,
    ...(Number.isSafeInteger(seed) && seed >= 0 ? { seed: seed % (2 ** 31 - 1) } : {}),
  };
}

async function runEngineJob(userDataPath, sender, payload, options, config) {
  runtimeSelection.assertSupportedTarget(CURRENT_PLATFORM, process.arch);
  const settings = config.resolveSettings ? config.resolveSettings(payload, options) : options.settings || {};
  const manifest = await loadManifest();
  if (!manifest.available) throw new Error(manifest.error || "Autochart engine is unavailable.");
  const generatorId = payload?.generatorId || manifest.generators[0]?.id;
  const matched = manifest.generators.find((item) => item.id === generatorId);
  const generator = config.fallbackToDefaultGenerator ? matched || manifest.generators[0] : matched;
  if (!generator) throw new Error(`Unknown or unsupported generator for ${CURRENT_PLATFORM}: ${generatorId}`);
  if (!payload?.audio?.path) throw new Error(config.missingAudioMessage);

  const requestedJobId = typeof payload?.jobId === "string" ? payload.jobId.trim() : "";
  const jobId = isValidJobId(requestedJobId) ? requestedJobId : crypto.randomUUID();
  if (ACTIVE_JOBS.has(jobId)) {
    throw new Error(`${config.jobLabel} job ${jobId} is already active.`);
  }
  if (terminalJobRecord(jobId)) {
    throw new Error(`${config.jobLabel} job ${jobId} is already completed.`);
  }
  // A job asked for while models are being removed starts once that ends
  // (then finds its model, or says it isn't downloaded).
  await waitForModelRemoval();
  if (ACTIVE_JOBS.has(jobId)) {
    throw new Error(`${config.jobLabel} job ${jobId} is already active.`);
  }
  registerActiveJob(jobId, config.commandName, sender);
  let cancelNotified = false;
  const checkCanceled = ({ notify = true } = {}) => {
    if (!isJobCanceled(jobId)) return;
    if (notify && !cancelNotified) {
      cancelNotified = true;
      sendJobEvent(sender, jobId, { type: "canceled" });
    }
    throw canceledError();
  };
  // Chart runs are counted (Inpaint included, as its own events); model
  // preparation isn't. The note in usage-runs.json is updated as the run
  // goes, so a quit or crash mid-run counts as interrupted at next start.
  const usage = usageCountsModule.usage();
  const isChartRun = config.commandName === "generate";
  const isInpaint = isChartRun && Boolean(payload?.inpaint);
  let runNote = null;
  let lastStage = "";
  let runStartedAt = 0;
  let usageFields = null;
  try {
    // Counting starts inside the try: a failure loading the helpers must not
    // break the run or leave the job registered (the finally clears it).
    if (usage && isChartRun) {
      usageFields = await loadUsageFields();
      const difficulty = usageFields.difficultyName(payload.inpaint?.difficulty || payload.difficulty);
      runNote = {
        kind: isInpaint ? "inpaint" : "generate",
        model: usageFields.modelName(generator.id),
        part: usageFields.partName(payload.part),
        difficulty,
        stage: "queued",
        engine: "",
        length: "",
      };
      if (!isInpaint) {
        usage.count("generate_started", { model: runNote.model, difficulty, part: runNote.part });
        if (payload.part === "vocals") {
          // Where the run's lyrics came from, once; the words themselves stay.
          const resolved = payload.generation?.resolved && typeof payload.generation.resolved === "object"
            ? payload.generation.resolved
            : {};
          const lyricsText = String(resolved.lyrics || "");
          const origin = ["pasted", "lookup", "lrc"].includes(payload.lyricsOrigin) ? payload.lyricsOrigin : "pasted";
          usage.count("vocals_lyrics", {
            kind: "generate",
            language: usageFields.languageCode(resolved.lyricsLanguage),
            lyrics: lyricsText ? origin : "none",
          });
        }
      }
      usage.noteRun(jobId, runNote);
    }
    checkCanceled();
    const cachedAudio = await cacheAnalysisAudio(
      userDataPath,
      payload.audio,
      sourceTransformFromPayload(payload),
      settings
    );
    checkCanceled();
    const ts = await loadTranscriberSettings();
    const prePathState = config.beforePreparePaths
      ? await config.beforePreparePaths({ cachedAudio, manifest, generator, settings, jobId, sender, ts })
      : null;
    const { jobDir, outputDir, jobPath, state: pathState } = await prepareJobPaths(userDataPath, jobId, settings);
    checkCanceled();
    await assertJobPathState(pathState);
    checkCanceled();

    const metadata = payload.metadata || {};
    const title = payload.title || metadata.title || path.basename(payload.audio.name || "Untitled", path.extname(payload.audio.name || ""));
    const baseJob = {
      schemaVersion: 1,
      jobId,
      generatorId: generator.id,
      generatorLabel: generator.label,
      generator,
      engineVersion: manifest.engineVersion,
      audioPath: cachedAudio.audioPath,
      audioSha256: cachedAudio.sha256,
      originalAudioSha256: cachedAudio.originalAudioSha256 || cachedAudio.sha256,
      audioIdentity: cachedAudio.identity || null,
      sourceTransform: cachedAudio.sourceTransform,
      outputDir,
      cacheDir: cacheRoot(userDataPath, settings),
      title,
      metadata,
      ...hardwareDeviceOverrides(settings),
      hardwareMode: settings.hardwareMode || "auto",
      keepStems: Boolean(settings.keepStems),
      engine: {
        platform: CURRENT_PLATFORM,
        runtime: generator.runtime?.current || null,
        modelsFolder: settings.modelsFolder || "",
        modelRoots: modelManager.rootCandidates(settings, manifest),
      },
      createdAt: Date.now(),
    };
    const jobState = await config.buildJob({
      baseJob,
      cachedAudio,
      manifest,
      generator,
      settings,
      jobId,
      jobDir,
      outputDir,
      prePathState,
      ts,
    });
    const job = jobState.job;
    await writeVerifiedAtomic(jobPath, `${JSON.stringify(job, null, 2)}\n`, {
      rootDirectory: jobDir,
      label: "Engine job",
    });
    await assertJobPathState(pathState);
    checkCanceled();
    sendJobEvent(sender, jobId, { type: "stage", stage: "queued", status: "completed" });

    // Working time only: from here, past the queue wait and any model work
    // the run finds already done.
    runStartedAt = Date.now();
    await runEngineProcess({
      sender,
      manifest,
      job,
      jobPath,
      commandName: config.commandName,
      pathState,
      onForward: (event) => {
        if (!usage || !runNote || !usageFields) return;
        // The note is only rewritten to disk when a field it sends changed:
        // forward sees every log and progress line of the run.
        let changed = false;
        if (event?.type === "runtime_fallback") {
          if (runNote.engine !== "cpu") {
            runNote.engine = "cpu";
            changed = true;
          }
        } else if (event?.type === "stage" && event.status === "running") {
          if (event.stage && event.stage !== lastStage) {
            runNote.stage = String(event.stage);
            lastStage = String(event.stage);
            changed = true;
          }
          if (event.device) {
            const engine = String(event.device).toLowerCase();
            if (engine !== runNote.engine) {
              runNote.engine = engine;
              changed = true;
            }
          }
          if (Number(event.audioSeconds) > 0) {
            const length = usageFields.songLengthRange(event.audioSeconds);
            if (length !== runNote.length) {
              runNote.length = length;
              changed = true;
            }
          }
        } else if (event?.type === "song_map" && event.kind === "mix" && Number(event.seconds) > 0) {
          // Cached separation and timing steps say nothing in their stage
          // events; the stored song map still knows the song's length.
          const length = usageFields.songLengthRange(event.seconds);
          if (length !== runNote.length) {
            runNote.length = length;
            changed = true;
          }
        }
        if (changed) usage.noteRun(jobId, runNote);
      },
    });
    await assertJobPathState(pathState);

    const resultPath = path.join(outputDir, "result.json");
    let resultRead;
    try {
      resultRead = await readContainedOutputFile(
        outputDir,
        resultPath,
        "Engine result JSON",
        64 * 1024 * 1024,
        pathState
      );
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const result = resultRead ? JSON.parse(resultRead.data.toString("utf8")) : null;
    if (!result) throw new Error(`Engine did not write result.json: ${resultPath}`);
    checkCanceled({ notify: !config.returnCanceled });
    if (result.status !== "completed") {
      const failure = new Error(
        `${config.failureLabel} failed${result.failedStage ? ` at ${result.failedStage}` : ""}: ${result.error || "unknown error"}`
      );
      // Which step failed, as a count field: the error's own text never goes.
      failure.stage = result.failedStage || lastStage || "";
      if (result.errorCode === ENGINE_WINDOWS_VC_RUNTIME) {
        failure.code = ENGINE_WINDOWS_VC_RUNTIME;
        failure.logPath = result.logPath || path.join(outputDir, "engine-process.log");
        // Electron only carries the message of a rejected IPC call.
        failure.message += ` See ${failure.logPath}`;
      }
      throw failure;
    }
    const extra = await config.finalize({
      result,
      job,
      jobState,
      prePathState,
      cachedAudio,
      manifest,
      generator,
      settings,
      jobId,
      outputDir,
      pathState,
      checkCanceled,
    });
    sendJobEvent(sender, jobId, { type: "stage", stage: "saved", status: "completed" });
    if (usage && runNote && usageFields && isChartRun) {
      const base = {
        model: runNote.model,
        part: runNote.part,
        difficulty: runNote.difficulty,
        engine: runNote.engine,
      };
      const minutes = usageFields.minutesRange((Date.now() - runStartedAt) / 1000);
      if (isInpaint) usage.count("inpaint_finished", { ...base, minutes });
      else {
        // A fully cached run may never have seen the song's length; the
        // generation report still has it.
        const length = runNote.length || usageFields.songLengthRange(extra?.report?.timing?.audioDuration);
        usage.count("generate_finished", { ...base, minutes, length });
      }
      usage.forgetRun(jobId);
    }
    return {
      ...result,
      jobId,
      status: "completed",
      generatorId: generator.id,
      generatorLabel: generator.label,
      audioSha256: cachedAudio.sha256,
      originalAudioSha256: cachedAudio.originalAudioSha256 || cachedAudio.sha256,
      sourceTransform: cachedAudio.sourceTransform,
      ...extra,
    };
  } catch (err) {
    if (err?.code === "CANCELED" || isJobCanceled(jobId)) {
      // A run stopped with Stop counts as cut short.
      if (usage && runNote && usageFields && isChartRun) {
        usage.count("run_interrupted", {
          kind: runNote.kind,
          model: runNote.model,
          part: runNote.part,
          stage: usageFields.stageName(runNote.stage),
          engine: runNote.engine,
          length: runNote.length,
          how: "stopped",
        });
        usage.forgetRun(jobId);
      }
      if (config.returnCanceled) return { jobId, status: "canceled" };
      if (!cancelNotified) {
        cancelNotified = true;
        sendJobEvent(sender, jobId, { type: "canceled" });
      }
      throw canceledError();
    }
    // A failed run: a fixed reason and the step, never the error's text.
    if (usage && runNote && usageFields && isChartRun) {
      const reason = usageFields.failureReason(err);
      usage.count(isInpaint ? "inpaint_failed" : "generate_failed", {
        model: runNote.model,
        part: runNote.part,
        difficulty: runNote.difficulty,
        engine: runNote.engine,
        stage: usageFields.stageName(err.stage || lastStage || "prepare"),
        reason,
        format: reason === "decode_failed" ? String(err?.format || "unknown") : "",
      });
      usage.forgetRun(jobId);
    }
    throw err;
  } finally {
    deregisterActiveJob(jobId);
  }
}

async function generateChart(userDataPath, sender, payload, options = {}) {
  return runEngineJob(userDataPath, sender, payload, options, {
    commandName: "generate",
    jobLabel: "Generation",
    failureLabel: "Engine generation",
    missingAudioMessage: "Choose path-backed audio before generating.",
    returnCanceled: true,
    // Recovery overrides only this job. The user's saved hardware preference is
    // unchanged, and renderer payloads cannot request arbitrary providers.
    resolveSettings: (jobPayload, jobOptions) =>
      jobPayload?.hardwareMode === "cpu"
        ? { ...jobOptions.settings, hardwareMode: "cpu", effectiveHardwareMode: "cpu" }
        : jobOptions.settings || {},
    beforePreparePaths: ({ cachedAudio, jobId }) => {
      // Tell the renderer where the run's analysis audio lives as soon as it is
      // cached. When the run uses lead-in silence this is the PADDED source — the
      // timeline the chart is being written in — and the live generation board
      // needs it to play the in-flight chart on the same clock as the final take.
      sendJobEvent(sender, jobId, {
        type: "analysis_audio",
        path: cachedAudio.audioPath,
        leadInSilenceMs: Number(cachedAudio.sourceTransform?.leadInSilenceMs) || 0,
      });
    },
    buildJob: async ({ baseJob, cachedAudio, generator, settings, jobDir, ts }) => {
      const sourceChart = await writeSourceChartForJob(jobDir, payload, ts.textValue);
      const generation = ts.normalizeGenerationPayload(payload.generation, generator.id, generator);
      const demucsSeparation = ts.plainObject(payload.demucsSeparation);
      const separationId = demucsWorkspace.separationIdFromPayload(
        demucsSeparation,
        DEFAULT_DEMUCS_ID
      );
      const requestedDemucsSourceTransform = separationId === DEFAULT_DEMUCS_ID
        ? cachedAudio.sourceTransform
        : demucsSeparation.sourceTransform || cachedAudio.sourceTransform || null;
      const demucsCompatible = !demucsSeparation.id ||
        (requestedDemucsSourceTransform?.key || "lead-in:0") === (cachedAudio.sourceTransform?.key || "lead-in:0");
      const demucsSourceTransform = separationId === DEFAULT_DEMUCS_ID
        ? cachedAudio.sourceTransform
        : demucsCompatible
          ? requestedDemucsSourceTransform
          : cachedAudio.sourceTransform;
      const selectedDemucsWorkspace = await demucsWorkspaceForId(
        userDataPath,
        cachedAudio.sha256,
        separationId,
        settings
      );
      const demucsSeparationPayload = demucsSeparation.id && demucsCompatible
        ? {
            id: separationId,
            name: demucsSeparation.name || "Selected separation",
            profile: demucsSeparation.profile || "Standard Demucs",
            sourceTransform: demucsSourceTransform,
            sourceVariantKey: demucsSourceTransform?.key || demucsSeparation.sourceVariantKey || "lead-in:0",
          }
        : null;
      return {
        separationId,
        job: {
          ...baseJob,
          ...(sourceChart ? { sourceChart } : {}),
          ...(payload.inpaint ? { inpaint: inpaintRequest(payload.inpaint, generator, ts.plainObject) } : {}),
          difficulty: payload.difficulty || "expert",
          // A part run on a song with no sections also writes the song's
          // (electron/generatedTake.cjs songSectionsWanted).
          ...(payload.songSections === true ? { songSections: true } : {}),
          generation,
          ...(demucsSeparationPayload ? { demucsSeparation: demucsSeparationPayload } : {}),
          demucsWorkspace: selectedDemucsWorkspace,
          timingWorkspace: await demucsWorkspace.resolveTimingWorkspace(cacheRoot(userDataPath, settings), cachedAudio.sha256),
        },
      };
    },
    finalize: async ({ result, job, jobState, cachedAudio, manifest, settings, outputDir, pathState }) => {
      let chartRead;
      try {
        chartRead = await readContainedOutputFile(
          outputDir,
          result.chartPath,
          "Generated chart",
          128 * 1024 * 1024,
          pathState
        );
      } catch {
        throw new Error(`Engine result has no readable chart: ${result.chartPath || "missing"}`);
      }
      const chartText = chartRead.data.toString("utf8");
      let report = null;
      if (result.reportPath) {
        const reportRead = await readContainedOutputFile(
          outputDir,
          result.reportPath,
          "Generated chart report",
          64 * 1024 * 1024,
          pathState
        );
        report = JSON.parse(reportRead.data.toString("utf8"));
      }
      if (result.timingPath) {
        await readContainedOutputFile(outputDir, result.timingPath, "Generated timing cache", 64 * 1024 * 1024, pathState);
      }
      const demucsWorkspacePath = await demucsWorkspaceForId(
        userDataPath,
        cachedAudio.sha256,
        jobState.separationId,
        settings
      );
      const separationStems = await separationStemSets(demucsWorkspacePath, manifest);
      const demucsStemDir = separationStems.stemDir;
      const demucsStems = separationStems.stems;
      const sourceSeparationBase = result.sourceSeparation || result.provenance?.sourceSeparation || job.demucsSeparation || null;
      const sourceSeparation = sourceSeparationBase
        ? {
            ...sourceSeparationBase,
            sourceTransform: sourceSeparationBase.sourceTransform || cachedAudio.sourceTransform || null,
            sourceVariantKey: sourceSeparationBase.sourceVariantKey || cachedAudio.sourceTransform?.key || "lead-in:0",
            cache: {
              workspace: demucsWorkspacePath,
              ...(demucsStemDir ? { stemDir: demucsStemDir } : {}),
            },
            ...(Object.keys(demucsStems).length ? { stems: demucsStems } : {}),
            ...(Object.keys(separationStems.stemSets).length ? { stemSets: separationStems.stemSets } : {}),
          }
        : null;
      return {
        analysisAudioSha256: cachedAudio.sha256,
        analysisAudioPath: cachedAudio.audioPath,
        chartText,
        report,
        sourceSeparation,
      };
    },
  });
}

async function prepareDemucs(userDataPath, sender, payload, options = {}) {
  return runEngineJob(userDataPath, sender, payload, options, {
    commandName: "prepare-demucs",
    jobLabel: "Preparation",
    failureLabel: "Demucs preparation",
    missingAudioMessage: "Choose path-backed audio before preparing Demucs.",
    fallbackToDefaultGenerator: true,
    beforePreparePaths: async ({ cachedAudio, settings, ts }) => {
      const separationId = demucsWorkspace.assertSeparationId(
        ts.textValue(payload.separationId, DEFAULT_DEMUCS_ID)
      );
      const separationName = ts.textValue(
        payload.name,
        separationId === DEFAULT_DEMUCS_ID ? "Default separation" : "Regenerated separation"
      );
      const workspace = await demucsWorkspaceForId(
        userDataPath,
        cachedAudio.sha256,
        separationId,
        settings
      );
      return { separationId, separationName, workspace };
    },
    buildJob: ({ baseJob, prePathState }) => ({
      job: {
        ...baseJob,
        command: "prepare-demucs",
        demucsWorkspace: prePathState.workspace,
        // Asked for to play the stems: a separation kept only as mel tables runs again.
        needStems: Boolean(payload.needStems),
        demucsSeparation: {
          id: prePathState.separationId,
          name: prePathState.separationName,
          profile: "Standard Demucs",
        },
      },
    }),
    finalize: async ({ prePathState, manifest, settings, checkCanceled }) => {
      await demucsWorkspace.ensureContainedDirectory(
        cacheRoot(userDataPath, settings),
        prePathState.workspace,
        { create: false }
      );
      const { stemDir, stems, stemSets } = await separationStemSets(prePathState.workspace, manifest);
      checkCanceled();
      return {
        id: prePathState.separationId,
        name: prePathState.separationName,
        profile: "Standard Demucs",
        stems,
        stemSets,
        cache: {
          workspace: prePathState.workspace,
          stemDir,
        },
      };
    },
  });
}

// Word by word: an LRC's timed lines aligned to the song's vocal with
// the installed vocals model's aligner. Nothing is saved here; the Lyrics tab
// makes its take from the matched times.
function alignLyricsRequest(value, plainObject) {
  const request = plainObject(value);
  const lines = (Array.isArray(request.lines) ? request.lines : []).slice(0, 4096).map((line) => ({
    start: Number(line?.start),
    // No end (null) stays null: Number(null) is 0, which would end the line
    // before it starts.
    end: line?.end != null && Number(line.end) > Number(line?.start) ? Number(line.end) : null,
    syllables: (Array.isArray(line?.syllables) ? line.syllables : []).slice(0, 128)
      .map((syllable) => String(syllable ?? "").slice(0, 160))
      .filter(Boolean),
  })).filter((line) => Number.isFinite(line.start) && line.start >= 0 && line.syllables.length);
  if (!lines.length) throw new Error("Word by word needs lyrics with times.");
  return { lines };
}

async function alignLyrics(userDataPath, sender, payload, options = {}) {
  const ts = await loadTranscriberSettings();
  return runEngineJob(userDataPath, sender, payload, options, {
    commandName: "align-lyrics",
    jobLabel: "Lyrics match",
    failureLabel: "Lyrics match",
    missingAudioMessage: "Choose path-backed audio before matching lyrics.",
    returnCanceled: true,
    resolveSettings: (jobPayload, jobOptions) =>
      jobPayload?.hardwareMode === "cpu"
        ? { ...jobOptions.settings, hardwareMode: "cpu", effectiveHardwareMode: "cpu" }
        : jobOptions.settings || {},
    buildJob: async ({ baseJob, cachedAudio, settings }) => ({
      job: {
        ...baseJob,
        demucsWorkspace: await demucsWorkspaceForId(
          userDataPath,
          cachedAudio.sha256,
          DEFAULT_DEMUCS_ID,
          settings
        ),
        alignLyrics: alignLyricsRequest(payload.alignLyrics, ts.plainObject),
      },
    }),
    finalize: async () => {},
  });
}

// Stores mel tables brought in with a song (an exported project) as that
// audio's default separation, so its takes regenerate without separating.
// tables: [{ stemSet, bytes }]. Tables already stored for the audio stay.
async function seedSeparation(userDataPath, payload = {}, { settings = {} } = {}) {
  const loaded = await loadManifest();
  if (!loaded.available) throw new Error(loaded.error || "Autochart engine is unavailable.");
  const manifest = loaded;
  const { plainObject } = await loadTranscriberSettings();
  const stemSets = new Map(manifestStemSets(manifest, plainObject).map((set) => [set.id, set]));
  const cachedAudio = await cacheAnalysisAudio(userDataPath, payload.audio, { leadInSilenceMs: 0 }, settings);
  const workspace = await demucsWorkspaceForId(userDataPath, cachedAudio.sha256, DEFAULT_DEMUCS_ID, settings);
  const root = cacheRoot(userDataPath, settings);
  const { tablesFileHeader } = await import("../shared/projectFile.js");
  for (const table of Array.isArray(payload.tables) ? payload.tables : []) {
    const stemSet = stemSets.get(String(table?.stemSet || ""));
    const bytes = Buffer.from(toUint8Array(table?.bytes));
    if (!stemSet || !bytes.length || !(await tablesFileHeader(bytes))) continue;
    const dir = path.join(
      workspace,
      stemSet.cacheSubdir || "stems",
      demucsWorkspace.stemFolderName(cachedAudio.sha256)
    );
    const tablesPath = path.join(dir, MEL_TABLES_FILE);
    if (await fileExists(tablesPath)) continue;
    await ensureRealDirectoryTree(root, dir);
    await writeVerifiedAtomic(tablesPath, bytes, { rootDirectory: root, label: "Stem mel tables" });
  }
  const found = await separationStemSets(workspace, manifest);
  return {
    audioSha256: cachedAudio.sha256,
    stems: found.stems,
    stemSets: found.stemSets,
    cache: { workspace },
  };
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}

// The canonical (realpath) roots an engine cache file may live under: the
// configured cache folder's engine dir, the legacy cache folder's engine dir,
// and the default userData cache. Shared by readDemucsStem and the streaming
// cache-URL resolvers, which enforce the same path boundary.
async function engineCacheRoots(userDataPath, settings = {}) {
  const roots = [
    cacheRoot(userDataPath, settings),
    settings?.legacyCacheFolder
      ? path.join(settings.legacyCacheFolder, "engine")
      : "",
    path.join(userDataPath, "cache", "engine"),
  ].filter(Boolean);
  const canonicalRoots = [];
  for (const root of [...new Set(roots.map((item) => path.resolve(item)))]) {
    try {
      canonicalRoots.push(await fs.realpath(root));
    } catch {
      /* unavailable cache root */
    }
  }
  return canonicalRoots;
}

async function readDemucsStem(userDataPath, stemPath, options = {}) {
  const raw = String(stemPath || "").trim();
  if (!raw) throw new Error("No stem path was provided.");
  const candidate = path.resolve(raw);
  const canonicalRoots = await engineCacheRoots(userDataPath, options.settings);
  const opened = await openVerifiedFile(candidate, { label: "Engine cache stem" });
  try {
    const canonicalFile = await fs.realpath(opened.path);
    if (!canonicalRoots.some((root) => isStrictChild(root, canonicalFile))) {
      throw new Error("Stem path is outside the Autochart engine cache.");
    }
    const read = await readHandle(opened.handle, { label: "Engine cache stem" });
    if (!sameIdentity(opened.identity, read.identity)) {
      throw new Error("Engine cache stem changed while it was being read.");
    }
    return read.data;
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

// Resolves an absolute engine cache path to its canonical file inside one of
// the canonical cache roots (same boundary as readDemucsStem: O_NOFOLLOW open,
// realpath, strict-child check), returning the opened handle and stat.
async function resolveEngineCacheFile(userDataPath, rawPath, options = {}, label = "Engine cache file") {
  const raw = String(rawPath || "").trim();
  if (!raw) throw new Error("No engine cache path was provided.");
  const candidate = path.resolve(raw);
  const canonicalRoots = await engineCacheRoots(userDataPath, options.settings);
  const opened = await openVerifiedFile(candidate, { label });
  try {
    const canonicalFile = await fs.realpath(opened.path);
    const root = canonicalRoots.find((item) => isStrictChild(item, canonicalFile));
    if (!root) throw new Error("Engine cache path is outside the Autochart engine cache.");
    const stat = await opened.handle.stat();
    if (!stat.isFile() || !sameIdentity(opened.identity, identityFromStat(stat))) {
      throw new Error(`${label} changed while it was being resolved.`);
    }
    return { canonicalFile, root, stat };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

// A safe autochart-media://cache/... streaming URL for an engine cache file
// (e.g. cached padded lead-in analysis audio), with its size so the renderer
// can decide streaming vs. an in-memory read without downloading the file.
async function engineCacheUrl(userDataPath, rawPath, options = {}) {
  const { canonicalFile, root, stat } = await resolveEngineCacheFile(userDataPath, rawPath, options, "Engine cache media");
  const relPath = path.relative(root, canonicalFile).split(path.sep).join("/");
  return {
    url: mediaCacheUrl(relPath, `${stat.size}-${Math.round(stat.mtimeMs)}`),
    name: path.basename(canonicalFile),
    size: stat.size,
    lastModified: stat.mtimeMs,
  };
}

// The media-protocol source for a cache-relative path (from
// autochart-media://cache/?p=...). The lexical shape was already checked by
// parseMediaCacheUrl; here the resolved candidate must realpath to a strict
// child of a canonical cache root, exactly like readDemucsStem.
async function engineCacheMediaSource(userDataPath, relPath, options = {}) {
  const rel = String(relPath || "");
  if (
    !rel ||
    rel.includes("\0") ||
    rel.includes("\\") ||
    path.isAbsolute(rel) ||
    rel.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("Invalid engine cache media path.");
  }
  const canonicalRoots = await engineCacheRoots(userDataPath, options.settings);
  for (const root of canonicalRoots) {
    const candidate = path.resolve(root, rel);
    let opened;
    try {
      opened = await openVerifiedFile(candidate, { label: "Engine cache media" });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    try {
      const canonicalFile = await fs.realpath(opened.path);
      if (!isStrictChild(root, canonicalFile)) {
        throw new Error("Engine cache media path escaped the Autochart engine cache.");
      }
      const stat = await opened.handle.stat();
      if (!stat.isFile() || !sameIdentity(opened.identity, identityFromStat(stat))) {
        throw new Error("Engine cache media changed while it was being opened.");
      }
      return {
        path: canonicalFile,
        name: path.basename(canonicalFile),
        size: stat.size,
        lastModified: stat.mtimeMs,
        device: stat.dev,
        inode: stat.ino,
      };
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }
  throw new Error("Engine cache media not found.");
}

function hasActiveJobs() {
  return ACTIVE_JOBS.size > 0;
}

// Every active job is killed: quitting the app ends the runs it started. A
// job still preparing has no child yet, so it's only marked canceled. Returns
// at once (nothing to wait for) and never throws.
function cancelAllJobs() {
  for (const entry of ACTIVE_JOBS.values()) {
    if (!entry) continue;
    entry.canceled = true;
    try {
      killActiveChild(entry);
    } catch {
      /* a child that's already gone */
    }
  }
  PENDING_CANCELS.clear();
}

module.exports = {
  loadManifest,
  hasActiveJobs,
  cancelAllJobs,
  __test: { registerActiveJob, deregisterActiveJob, waitForModelRemoval, alignLyricsRequest },
  generateChart,
  alignLyrics,
  cancelJob,
  prepareDemucs,
  readDemucsStem,
  seedSeparation,
  cacheAudio,
  cacheAnalysisAudio,
  resolveEntryProcess,
  rewriteJobForCpu,
  engineCacheRoots,
  resolveEngineCacheFile,
  engineCacheUrl,
  engineCacheMediaSource,
};
