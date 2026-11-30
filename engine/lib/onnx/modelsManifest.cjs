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
  manifestComponents,
  mergeComponentManifests,
  hasComponent,
  sharedComponentIds,
  DEMUCS_SOURCES,
} = require("./manifest.mjs");
const { parseNpz } = require("./prefixTables.mjs");

// Where model folders are looked for, in order: the job's models folder, the
// app's other model roots (job.engine.modelRoots), then engine/models-onnx (a
// development checkout keeps its models there). Each folder, a part's or a
// component's, is found on its own, so they needn't share a root.
function modelRoots(engineRoot, job) {
  const roots = [];
  const add = (value) => {
    const raw = String(value || "").trim();
    if (!raw) return;
    const resolved = path.resolve(raw);
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  add(job?.engine?.modelsFolder);
  for (const root of Array.isArray(job?.engine?.modelRoots) ? job.engine.modelRoots : []) add(root);
  add(path.join(engineRoot, "models-onnx"));
  return roots;
}

function findModelFolder(engineRoot, job, folderName) {
  for (const root of modelRoots(engineRoot, job)) {
    const folder = path.join(root, folderName);
    if (fs.existsSync(path.join(folder, "manifest.json"))) return folder;
  }
  return null;
}

function resolveModelsFolder(engineRoot, job) {
  const folderName = onnxFolderName(job);
  const found = findModelFolder(engineRoot, job, folderName);
  if (found) return found;
  // A modelsFolder that points straight at a model folder only stands in for v1.
  const override = job?.engine?.modelsFolder;
  if (override && folderName === DEFAULT_ONNX_FOLDER && fs.existsSync(path.join(override, "manifest.json"))) {
    return override;
  }
  return path.join(engineRoot, "models-onnx", folderName);
}

async function readManifestAt(folder) {
  const manifestPath = path.join(folder, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`ONNX models manifest not found: ${manifestPath}`);
  }
  return JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
}

class MissingComponentError extends Error {
  constructor(id) {
    super(`The model file set ${id} isn't installed. Download the model again in Settings.`);
    this.name = "MissingComponentError";
    this.code = "component_missing";
    this.component = id;
  }
}

// A part's manifest merged with its components' (see mergeComponentManifests):
// a missing component it needs throws, a missing optional one is left out.
// manifest.folder is the part's folder (its tables and other files);
// manifest.componentFolders says where each component's graphs are.
async function withComponents(engineRoot, job, part, folder, extraOptional = []) {
  const { required, optional } = manifestComponents(part);
  const components = [];
  const componentFolders = {};
  for (const id of [...required, ...optional, ...extraOptional.filter((id) => id && !required.includes(id) && !optional.includes(id))]) {
    const componentFolder = findModelFolder(engineRoot, job, id);
    if (!componentFolder) {
      if (required.includes(id)) throw new MissingComponentError(id);
      continue;
    }
    components.push({ id, manifest: await readManifestAt(componentFolder) });
    componentFolders[id] = componentFolder;
  }
  const manifest = components.length || required.length || optional.length
    ? mergeComponentManifests(part, components)
    : { ...part };
  manifest.folder = folder;
  manifest.componentFolders = componentFolders;
  return manifest;
}

async function loadModelsManifest(engineRoot, job) {
  const folder = resolveModelsFolder(engineRoot, job);
  return withComponents(engineRoot, job, await readManifestAt(folder), folder);
}

// The manifest with one more component merged in, when it's installed (a
// model that doesn't name the masked-diffusion beat finder borrows it), or
// null when it isn't.
async function borrowComponent(engineRoot, job, manifest, id) {
  if (!id) return null;
  if (hasComponent(manifest, id)) return manifest;
  if (!findModelFolder(engineRoot, job, id)) return null;
  const { folder, componentFolders, loadedComponents, ...part } = manifest;
  const borrowed = await withComponents(engineRoot, job, { ...part, graphs: ownGraphs(manifest) }, folder, [id]);
  return borrowed;
}

// A merged manifest's own graphs (those not from a component).
function ownGraphs(manifest) {
  return Object.fromEntries(Object.entries(manifest.graphs || {}).filter(([, graph]) => !graph?.component));
}

// The folder a graph's files are in: its component's, or the part's own.
function graphFolder(manifest, entry) {
  if (!entry.component) return manifest.folder;
  const folder = manifest.componentFolders?.[entry.component];
  if (!folder) throw new MissingComponentError(entry.component);
  return folder;
}

function graphPath(manifest, role, device = null) {
  const entry = graphEntry(manifest, role);
  const resolved = path.resolve(graphFolder(manifest, entry), graphFile(entry, device));
  if (!fs.existsSync(resolved)) {
    throw new Error(`ONNX graph file missing (role=${role}): ${resolved}`);
  }
  return resolved;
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
  borrowComponent,
  findModelManifest,
  modelRoots,
  sharedComponentIds,
  MissingComponentError,
  graphPath,
  loadNpz,
  demucsOrchestration,
  onnxFolderName,
  DEMUCS_SOURCES,
};
