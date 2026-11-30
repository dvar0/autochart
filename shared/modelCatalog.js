// The model catalog (engine/catalog.json) read the same way by the desktop
// installer and scan and by the browser version: which components a model
// needs, which of their files a device loads, where each file comes from and
// what a download would still fetch.
//
// A component is one versioned folder of files in one repo. Its `requires`
// are the components it can't run without (the stem model, the beat finder);
// `optionalRequires` are used when present (another beat finder). A file may
// list the `devices` it's loaded on (a graph's CPU or WebGPU build); files
// without one are loaded everywhere.

export const LEGACY_REPO = "legacy";
export const HUB_URL = "https://huggingface.co";

const list = (value) => (Array.isArray(value) ? value.map((item) => String(item || "").trim()).filter(Boolean) : []);

export function componentsById(catalog) {
  return new Map((Array.isArray(catalog?.components) ? catalog.components : []).map((component) => [component.id, component]));
}

export function componentRequires(component) {
  return list(component?.requires);
}

export function componentOptionalRequires(component) {
  return list(component?.optionalRequires);
}

// ids and every component they require, requirements first. Unknown ids and
// cycles throw.
export function componentClosure(catalog, ids, { byId = componentsById(catalog) } = {}) {
  const order = [];
  const done = new Set();
  const visit = (id, path) => {
    if (done.has(id)) return;
    if (!byId.has(id)) throw new Error(`The model catalog has no component ${id}.`);
    if (path.includes(id)) throw new Error(`The model catalog's components require each other: ${[...path, id].join(" -> ")}`);
    for (const dep of componentRequires(byId.get(id))) visit(dep, [...path, id]);
    done.add(id);
    order.push(id);
  };
  for (const id of list(ids)) visit(id, []);
  return order;
}

export function packComponentIds(catalog, pack) {
  return componentClosure(catalog, list(pack?.components));
}

// Every component some other component may use (requires or optionalRequires).
export function sharedComponentIds(catalog) {
  const ids = new Set();
  for (const component of componentsById(catalog).values()) {
    for (const id of [...componentRequires(component), ...componentOptionalRequires(component)]) ids.add(id);
  }
  return ids;
}

export function fileDevices(file) {
  return list(file?.devices);
}

// Whether a device loads this file (no device: every file).
export function fileForDevice(file, device) {
  if (!device) return true;
  const devices = fileDevices(file);
  return !devices.length || devices.includes(device);
}

// devices: null (every file), one device, or several (a job that runs some
// stages on WebGPU and others on the CPU).
export function fileForDevices(file, devices) {
  if (!devices) return true;
  const wanted = Array.isArray(devices) ? devices : [devices];
  return wanted.some((device) => fileForDevice(file, device));
}

// The remote files of these components, each path once.
export function componentFiles(catalog, ids, { devices = null, byId = componentsById(catalog), remoteOnly = false } = {}) {
  const files = new Map();
  for (const id of ids) {
    const component = byId.get(id);
    for (const file of Array.isArray(component?.files) ? component.files : []) {
      if (remoteOnly && file.source !== "remote") continue;
      if (file.source === "remote" && !fileForDevices(file, devices)) continue;
      if (!files.has(file.path)) files.set(file.path, { ...file, component: id });
    }
  }
  return [...files.values()];
}

// Bytes of distinct content (the same bytes in two folders count once).
export function uniqueBytes(files) {
  const bySha = new Map();
  for (const file of files) bySha.set(file.sha256 || file.path, Number(file.size) || 0);
  let total = 0;
  for (const size of bySha.values()) total += size;
  return total;
}

export function componentRepo(component) {
  return String(component?.repo || LEGACY_REPO);
}

// Where a component's files are downloaded from: its repo at its pinned
// revision, or the forced base (a local test server, the dev server's /models)
// when one is given, every repo then resolving against it as
// <override>/<component id>/<file>. Null when the repo isn't published yet.
export function repoBaseUrl(catalog, repoName, override = "") {
  const forced = String(override || "").trim().replace(/\/+$/, "");
  if (forced) return forced;
  const repo = catalog?.repos?.[repoName];
  const hub = String(repo?.hub || "").trim();
  const revision = String(repo?.revision || "").trim();
  if (!hub || !revision) return null;
  return `${HUB_URL}/${hub}/resolve/${revision}`;
}

export function encodeCatalogPath(filePath) {
  return String(filePath || "").split("/").map((part) => encodeURIComponent(part)).join("/");
}

export function fileUrl(catalog, component, file, override = "") {
  const base = repoBaseUrl(catalog, componentRepo(component), override);
  return base ? `${base}/${encodeCatalogPath(file.path)}` : null;
}

// What fetching `ids` would still download: the asked components' own files
// and those of the components they require, without what `has(file)` says is
// already there. Sizes count distinct bytes.
export function downloadPlan(catalog, ids, { has = () => false, devices = null } = {}) {
  const byId = componentsById(catalog);
  const closure = componentClosure(catalog, ids, { byId });
  const own = new Set(list(ids));
  const missing = (componentIds) => componentFiles(catalog, componentIds, { devices, byId, remoteOnly: true })
    .filter((file) => !has(file));
  const ownFiles = missing(closure.filter((id) => own.has(id)));
  const ownShas = new Set(ownFiles.map((file) => file.sha256));
  const sharedFiles = missing(closure.filter((id) => !own.has(id))).filter((file) => !ownShas.has(file.sha256));
  return {
    componentIds: closure,
    ownBytes: uniqueBytes(ownFiles),
    sharedBytes: uniqueBytes(sharedFiles),
    totalBytes: uniqueBytes([...ownFiles, ...sharedFiles]),
    files: [...ownFiles, ...sharedFiles],
  };
}

// Components no longer needed once `keepIds` (the components of the models
// that stay) are kept: everything else the catalog knows. Never returns a
// kept component or one a kept component requires.
export function unneededComponentIds(catalog, keepIds) {
  const keep = new Set(componentClosure(catalog, keepIds));
  return [...componentsById(catalog).keys()].filter((id) => !keep.has(id));
}
