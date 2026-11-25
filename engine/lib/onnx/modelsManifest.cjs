"use strict";

// Desktop side of the models manifest: model folders and graph files on disk.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const {
  DEFAULT_ONNX_FOLDER,
  onnxFolderName,
  graphEntry,
  graphFile,
  demucsOrchestration,
  DEMUCS_SOURCES,
} = require("./manifest.mjs");
const { parseNpz } = require("./prefixTables.mjs");

function resolveModelsFolder(engineRoot, job) {
  const folderName = onnxFolderName(job);
  const override = job?.engine?.modelsFolder;
  if (override && fs.existsSync(path.join(override, folderName, "manifest.json"))) {
    return path.join(override, folderName);
  }
  // A modelsFolder that points straight at a model folder only stands in for v1.
  if (override && folderName === DEFAULT_ONNX_FOLDER && fs.existsSync(path.join(override, "manifest.json"))) {
    return override;
  }
  return path.join(engineRoot, "models-onnx", folderName);
}

async function loadModelsManifest(engineRoot, job) {
  const folder = resolveModelsFolder(engineRoot, job);
  const manifestPath = path.join(folder, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`ONNX models manifest not found: ${manifestPath}`);
  }
  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
  manifest.folder = folder;
  return manifest;
}

function graphPath(manifest, role, device = null) {
  const entry = graphEntry(manifest, role);
  const resolved = path.resolve(manifest.folder, graphFile(entry, device));
  if (!fs.existsSync(resolved)) {
    throw new Error(`ONNX graph file missing (role=${role}): ${resolved}`);
  }
  return resolved;
}

// The masked-diffusion beat finder isn't tied to a model: a run whose model
// folder doesn't have it borrows it from another installed folder that does
// (the first of `folderNames` with its stage and graphs on disk).
const MD_BEAT_ROLES = ["md-beat-mel", "md-beat-frontend", "md-beat-core"];
async function findMdBeatManifest(engineRoot, job, folderNames = []) {
  return findModelManifest(engineRoot, job, folderNames, (manifest) => {
    if (manifest.stages?.beat?.md?.format !== "md_beat_this_v1") return false;
    MD_BEAT_ROLES.forEach((role) => graphPath(manifest, role));
    return true;
  });
}

// The manifest of the first installed model folder of `folderNames` that
// `accepts` (which may throw, e.g. on a missing graph), or null.
async function findModelManifest(engineRoot, job, folderNames, accepts) {
  for (const onnxFolder of folderNames) {
    const borrowed = { ...job, generator: { ...(job?.generator || {}), models: { ...(job?.generator?.models || {}), onnxFolder } } };
    try {
      const manifest = await loadModelsManifest(engineRoot, borrowed);
      if (await accepts(manifest)) return manifest;
    } catch {
      // Not installed, or missing a graph: try the next folder.
    }
  }
  return null;
}

// loadNpz(path) -> Map<memberName (without trailing .npy), {shape, data}>
function loadNpz(filePath) {
  return parseNpz(fs.readFileSync(filePath), { inflateRaw: (raw) => zlib.inflateRawSync(raw) });
}

module.exports = {
  loadModelsManifest,
  findMdBeatManifest,
  findModelManifest,
  graphPath,
  loadNpz,
  demucsOrchestration,
  onnxFolderName,
  DEMUCS_SOURCES,
};
