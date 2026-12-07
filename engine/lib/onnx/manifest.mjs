// Models-manifest reading shared by the desktop and browser engines. Where the
// manifest and its graphs come from (a folder, a URL) is the host's business.

// Each generator names its model folder (generator.models.onnxFolder in
// engine/manifest.json). Jobs without one are v1 jobs.
export const DEFAULT_ONNX_FOLDER = "fretformer-v1";

export function onnxFolderName(job) {
  const folder = String(job?.generator?.models?.onnxFolder || "").trim();
  return folder || DEFAULT_ONNX_FOLDER;
}

// ----- components -----
// A model folder can name shared components (versioned folders such as
// "melsplit-1"), each with its own manifest.json holding its graphs and
// stage settings: "components" it can't run without, "optionalComponents" it
// uses when present (another beat finder). The host loads the part's manifest
// and those of the components it has, and mergeComponentManifests gives the
// stages the manifest they read, as if every graph sat in one folder.

export function manifestComponents(manifest) {
  const list = (value) => (Array.isArray(value) ? value.map((id) => String(id || "").trim()).filter(Boolean) : []);
  const required = [...new Set(list(manifest?.components))];
  const optional = [...new Set(list(manifest?.optionalComponents))].filter((id) => !required.includes(id));
  return { required, optional };
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// part: the part's own manifest. components: [{ id, manifest }] in the order
// they apply (the part's own graphs and stage settings apply last). Each
// component graph is tagged with its component (graph.component), so hosts
// load it from that component's folder; a stage's settings are merged key by
// key (stages.beat gets the Beat This settings from one component and the
// masked-diffusion ones from another). loadedComponents lists what was merged.
export function mergeComponentManifests(part, components = []) {
  const graphs = {};
  const stages = {};
  const mergeStages = (from) => {
    for (const [name, stage] of Object.entries(isPlainObject(from) ? from : {})) {
      stages[name] = isPlainObject(stage) && isPlainObject(stages[name]) ? { ...stages[name], ...stage } : stage;
    }
  };
  for (const { id, manifest } of components) {
    for (const [key, graph] of Object.entries(isPlainObject(manifest?.graphs) ? manifest.graphs : {})) {
      if (isPlainObject(graph)) graphs[key] = { ...graph, component: id };
    }
    mergeStages(manifest?.stages);
  }
  for (const [key, graph] of Object.entries(isPlainObject(part?.graphs) ? part.graphs : {})) graphs[key] = graph;
  mergeStages(part?.stages);
  return { ...part, graphs, stages, loadedComponents: components.map(({ id }) => id) };
}

// Whether a merged manifest has a component (see mergeComponentManifests).
export function hasComponent(manifest, id) {
  return Array.isArray(manifest?.loadedComponents) && manifest.loadedComponents.includes(id);
}

// The shared components engine/manifest.json names for every model to use:
// { mdBeat, beatThis } (component ids).
export function sharedComponentIds(engineManifest) {
  const shared = isPlainObject(engineManifest?.sharedComponents) ? engineManifest.sharedComponents : {};
  return { mdBeat: String(shared.mdBeat || ""), beatThis: String(shared.beatThis || "") };
}

export function graphEntry(manifest, role) {
  const graphs = manifest?.graphs || {};
  const entry = Object.values(graphs).find((g) => g.role === role);
  if (!entry) throw new Error(`ONNX graph role not found in manifest: ${role}`);
  return entry;
}

// A graph can ship a file per device (deviceFiles { cpu, webgpu }): int8
// weights run fastest on the CPU and on WebGPU in different forms. Other
// devices, and graphs without one, load `file`.
export function graphFile(entry, device = null) {
  const own = device && entry.deviceFiles && entry.deviceFiles[device];
  return own || entry.file;
}

export function graphDevices(entry) {
  return entry.deviceFiles ? Object.keys(entry.deviceFiles) : [];
}

export const DEMUCS_SOURCES = ["drums", "bass", "other", "vocals"];

// stages.demucs.stems lists the stems written to the cache and read by the
// transcriber; stages.demucs.stemFold says which model sources sum into each
// (htdemucs_6s: other = other + piano). Without either, stems = sources.
function demucsStemPlan(stage, sources) {
  const stems = Array.isArray(stage.stems) && stage.stems.length ? stage.stems.map(String) : sources;
  const foldIn = stage.stemFold && typeof stage.stemFold === "object" ? stage.stemFold : {};
  const stemFold = {};
  const used = new Set();
  for (const stem of stems) {
    const parts = Array.isArray(foldIn[stem]) && foldIn[stem].length ? foldIn[stem].map(String) : [stem];
    for (const part of parts) {
      if (!sources.includes(part)) {
        throw new Error(`Demucs stem ${stem} folds unknown source ${part} (sources: ${sources.join(",")})`);
      }
      if (used.has(part)) throw new Error(`Demucs source ${part} is folded into more than one stem.`);
      used.add(part);
    }
    stemFold[stem] = parts;
  }
  return { stems, stemFold };
}

export function demucsOrchestration(manifest) {
  const stage = manifest?.stages?.demucs || {};
  const sampleRate = Number(stage.sampleRate || 44100);
  const audioChannels = Number(stage.audioChannels || 2);
  const nfft = Number(stage.nfft || 4096);
  const hopLength = Number(stage.hopLength || 1024);
  const segmentLength = Number(stage.segmentLength || 343980);
  const overlap = Number(stage.overlap ?? 0.25);
  const transitionPower = Number(stage.transitionPower ?? 1.0);
  const sources = Array.isArray(stage.sources) && stage.sources.length
    ? stage.sources.map(String)
    : DEMUCS_SOURCES;
  const model = String(stage.tagName || "htdemucs");
  const { stems, stemFold } = demucsStemPlan(stage, sources);
  return { sampleRate, audioChannels, nfft, hopLength, segmentLength, overlap, transitionPower, sources, model, stems, stemFold };
}
