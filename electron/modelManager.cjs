const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const runtimeSelection = require("./runtimeSelection.cjs");
const modelCatalog = require("../shared/modelCatalog.js");

const APP_ROOT = path.resolve(__dirname, "..");
const ENGINE_ROOT = path.join(APP_ROOT, "engine");
const CATALOG_PATH = path.join(ENGINE_ROOT, "catalog.json");
const CURRENT_PLATFORM = process.platform;

function defaultEngineRoot() {
  return path.resolve(process.env.AUTOCHART_ENGINE_PATH || ENGINE_ROOT);
}

function engineRootFromManifest(manifest = {}) {
  return path.resolve(manifest.engineRoot || defaultEngineRoot());
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function supportsCurrentPlatform(item) {
  return runtimeSelection.supportsPlatformAndArchitecture(item, CURRENT_PLATFORM, process.arch);
}

function uniquePush(list, value) {
  const raw = String(value || "").trim();
  if (!raw) return;
  const resolved = path.resolve(raw);
  if (!list.includes(resolved)) list.push(resolved);
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function loadCatalog(manifest = null) {
  const catalogPath = manifest?.engineRoot ? path.join(engineRootFromManifest(manifest), "catalog.json") : CATALOG_PATH;
  if (catalogPath !== CATALOG_PATH && (await fileExists(catalogPath))) return readJson(catalogPath);
  return readJson(CATALOG_PATH);
}

async function loadManifest() {
  const engineRoot = defaultEngineRoot();
  const manifestPath = path.join(engineRoot, "manifest.json");
  return {
    ...(await readJson(manifestPath)),
    engineRoot,
    manifestPath,
  };
}

function rootCandidates(settings = {}, manifest = {}) {
  const roots = [];
  uniquePush(roots, settings.modelsFolder);
  uniquePush(roots, process.env.AUTOCHART_MODELS_ROOT);
  // Dev-checkout fallback: the ONNX graphs ship as symlinks under
  // engineRoot/models-onnx/ in development. A packaged build finds them via
  // settings.modelsFolder after install; this only matches in a dev checkout.
  const engineRoot = engineRootFromManifest(manifest);
  uniquePush(roots, path.join(engineRoot, "models-onnx"));
  return roots;
}

function fileCandidates(filePath, roots) {
  const raw = String(filePath || "").trim();
  if (!raw) return [];
  if (path.isAbsolute(raw)) return runtimeSelection.executablePathCandidates(raw);

  const normalized = raw.replace(/\\/g, "/");
  const withoutModels = normalized.startsWith("models/") ? normalized.slice("models/".length) : "";
  const candidates = [];
  const pushCandidate = (candidate) => {
    for (const executablePath of runtimeSelection.executablePathCandidates(candidate)) {
      uniquePush(candidates, executablePath);
    }
  };
  for (const root of roots) {
    pushCandidate(path.join(root, normalized));
    if (withoutModels) pushCandidate(path.join(root, withoutModels));
    if (!normalized.startsWith("models/")) pushCandidate(path.join(root, "models", normalized));
  }
  return candidates;
}

// Digests of verified files, keyed by resolved path. Each entry is reused only
// while the file's stat signature is unchanged, so a replaced or edited file
// is hashed again. The map is enough on its own (tests, one-shot scripts).
// The app points setDigestCacheFile at a JSON file in user data so the next
// launch skips the hash; a missing or unreadable file just means hashing again.
const digestCache = new Map();
// path + signature -> in-flight hash, so overlapping scans read each file once.
const digestInflight = new Map();
let digestCachePath = "";
let digestEpoch = 0;
let digestDirty = false;
let digestLoad = Promise.resolve();
let persistChain = Promise.resolve();
let persistTimer = null;
let persistScheduled = false;

function setDigestCacheFile(filePath) {
  const next = filePath ? path.resolve(String(filePath)) : "";
  if (next === digestCachePath) return;
  digestCachePath = next;
  digestEpoch += 1;
  const epoch = digestEpoch;
  digestLoad = next ? readDigestFile(next, epoch) : Promise.resolve();
}

async function readDigestFile(filePath, epoch) {
  try {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8"));
    const entries = raw?.entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    if (epoch !== digestEpoch) return;
    for (const [fileKey, entry] of Object.entries(entries)) {
      if (epoch !== digestEpoch) return;
      if (!fileKey || !entry || typeof entry.signature !== "string" || typeof entry.digest !== "string") continue;
      if (!/^[a-f0-9]{64}$/i.test(entry.digest)) continue;
      if (!digestCache.has(fileKey)) digestCache.set(fileKey, { signature: entry.signature, digest: entry.digest });
    }
  } catch {
    // Missing or corrupt: the next scan hashes the files and writes a new cache.
  }
}

async function writeDigestCache() {
  if (!digestCachePath) return;
  const epoch = digestEpoch;
  const target = digestCachePath;
  const entries = {};
  for (const [fileKey, entry] of digestCache) {
    if (entry?.signature && entry?.digest) entries[fileKey] = { signature: entry.signature, digest: entry.digest };
  }
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const temporary = path.join(dir, `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    await fs.writeFile(temporary, `${JSON.stringify({ version: 1, entries })}\n`, "utf8");
    if (epoch !== digestEpoch || digestCachePath !== target) {
      await fs.rm(temporary, { force: true });
      return;
    }
    await fs.rename(temporary, target);
  } catch (err) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw err;
  }
}

function enqueueDigestWrite() {
  if (!digestCachePath) return persistChain;
  if (persistScheduled) return persistChain;
  persistScheduled = true;
  persistChain = persistChain.then(async () => {
    try {
      while (digestDirty && digestCachePath) {
        digestDirty = false;
        try {
          await writeDigestCache();
        } catch {
          digestDirty = true;
          break;
        }
      }
    } finally {
      persistScheduled = false;
    }
  }).catch(() => {
    persistScheduled = false;
  });
  return persistChain;
}

function scheduleDigestPersist() {
  if (!digestCachePath) return;
  digestDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    enqueueDigestWrite();
  }, 200);
}

async function flushDigestCache() {
  if (!digestCachePath) return;
  try {
    await digestLoad;
  } catch {
    // The load already ignores a bad file.
  }
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!digestDirty && !persistScheduled) return;
  try {
    await enqueueDigestWrite();
  } catch {
    // A cache that can't be saved is hashed again next launch.
  }
}

function clearDigestCache() {
  digestEpoch += 1;
  digestCache.clear();
  digestInflight.clear();
  digestDirty = false;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!digestCachePath) return;
  const target = digestCachePath;
  const epoch = digestEpoch;
  // After any write already in flight, so its rename can't land past the
  // removal and leave a stale cache file behind. A write that became due
  // again meanwhile holds fresher entries, so the file stays for it.
  digestLoad = Promise.resolve(digestLoad)
    .then(() => persistChain)
    .then(async () => {
      if (epoch !== digestEpoch || digestCachePath !== target) return;
      if (digestDirty || persistScheduled) return;
      await fs.rm(target, { force: true });
    })
    .catch(() => {});
}

async function cachedSha256(filePath, stat) {
  await digestLoad;
  const resolved = path.resolve(filePath);
  const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  const cached = digestCache.get(resolved);
  if (cached?.signature === signature) return cached.digest;
  const key = `${resolved}\0${signature}`;
  const existing = digestInflight.get(key);
  if (existing) return existing;
  const epoch = digestEpoch;
  const pending = sha256(resolved).then((digest) => {
    if (epoch === digestEpoch) {
      digestCache.set(resolved, { signature, digest });
      scheduleDigestPersist();
    }
    return digest;
  });
  digestInflight.set(key, pending);
  pending.finally(() => {
    if (digestInflight.get(key) === pending) digestInflight.delete(key);
  }).catch(() => {});
  return pending;
}

async function sha256(filePath) {
  const hash = crypto.createHash("sha256");
  const handle = await fs.open(filePath, "r");
  try {
    const stream = handle.createReadStream();
    for await (const chunk of stream) hash.update(chunk);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function isGitLfsPointer(filePath, size) {
  if (!Number.isFinite(size) || size <= 0 || size > 1024 * 1024) return false;
  const handle = await fs.open(filePath, "r");
  try {
    const prefix = Buffer.alloc(Math.min(160, Math.max(1, size)));
    await handle.read(prefix, 0, prefix.length, 0);
    return prefix.toString("utf8").startsWith("version https://git-lfs.github.com/spec");
  } finally {
    await handle.close();
  }
}

function catalogScanFiles(catalog = {}) {
  const files = [];
  for (const component of Array.isArray(catalog.components) ? catalog.components : []) {
    for (const file of Array.isArray(component?.files) ? component.files : []) {
      if (file?.path) files.push(file);
    }
  }
  return files;
}

async function loadInstalledCatalogs(roots) {
  const catalogs = new Map();
  for (const root of roots) {
    try {
      const catalog = await readJson(path.join(root, "catalog.json"));
      const files = new Map();
      for (const file of catalogScanFiles(catalog)) {
        files.set(normalizePathKey(file.path), file);
      }
      catalogs.set(root, files);
    } catch {
      // A missing installed catalog just means we fall back to hashing files.
    }
  }
  return catalogs;
}

function installedCatalogEntry(candidate, filePath, roots, installedCatalogs) {
  const fileKey = normalizePathKey(filePath);
  for (const root of roots) {
    const relative = path.relative(root, candidate);
    if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const catalog = installedCatalogs.get(root);
    if (!catalog) continue;
    return catalog.get(normalizePathKey(relative)) || catalog.get(fileKey) || null;
  }
  return null;
}

async function inspectFile(file, roots, installedCatalogs = new Map()) {
  const candidates = fileCandidates(file?.path, roots);
  const useInstalledCatalog = file?.verify !== false;
  for (const candidate of candidates) {
    if (!(await fileExists(candidate))) continue;
    const stat = await fs.stat(candidate);
    const installed = useInstalledCatalog ? installedCatalogEntry(candidate, file.path, roots, installedCatalogs) : null;
    const expectedSize =
      Number(file.size) > 0
        ? Number(file.size)
        : Number(installed?.size) > 0
          ? Number(installed.size)
          : 0;
    const expectedSha256 = file.sha256 || installed?.sha256 || "";
    if (await isGitLfsPointer(candidate, stat.size)) {
      return {
        path: file.path,
        resolvedPath: candidate,
        status: "corrupt",
        size: stat.size,
        message: "File is a Git LFS pointer, not a downloaded model.",
      };
    }
    if (expectedSize > 0 && stat.size !== expectedSize) {
      return {
        path: file.path,
        resolvedPath: candidate,
        status: "corrupt",
        size: stat.size,
        expectedSize,
        message: "File size does not match the catalog.",
      };
    }
    if (expectedSha256) {
      const digest = await cachedSha256(candidate, stat);
      if (digest !== expectedSha256) {
        return {
          path: file.path,
          resolvedPath: candidate,
          status: "corrupt",
          size: stat.size,
          sha256: digest,
          expectedSha256,
          message: "SHA256 does not match the catalog.",
        };
      }
      return {
        path: file.path,
        resolvedPath: candidate,
        status: "ready",
        size: stat.size,
        sha256: digest,
      };
    }
    return {
      path: file.path,
      resolvedPath: candidate,
      status: "ready",
      size: stat.size,
    };
  }
  return {
    path: file?.path || "",
    resolvedPath: "",
    status: "missing",
    candidates,
    message: "File is missing.",
  };
}

function requirementIdsForMode(value, settings = {}) {
  if (Array.isArray(value)) return value;
  const object = plainObject(value);
  const mode = runtimeSelection.effectiveHardwareMode(settings, CURRENT_PLATFORM);
  const modeIds = mode ? object[mode] : null;
  if (Array.isArray(modeIds)) return modeIds;
  return Array.isArray(object.default) ? object.default : [];
}

function requirementIdsForGenerator(generatorRequirements, generatorId, settings = {}) {
  const raw = generatorRequirements[generatorId];
  if (Array.isArray(raw)) return raw;
  const object = plainObject(raw);
  const platformIds = object[CURRENT_PLATFORM];
  if (platformIds !== undefined) return requirementIdsForMode(platformIds, settings);
  return requirementIdsForMode(object.default, settings);
}

// ids with every component they require (the stem model, mel features, the
// beat finder), requirements first. Ids the catalog doesn't know stay, so
// they're reported missing.
function withRequiredComponents(catalog, ids) {
  const byId = catalogComponentsById(catalog);
  const known = ids.filter((id) => byId.has(id));
  const closure = modelCatalog.componentClosure(catalog, known, { byId });
  return [...closure, ...ids.filter((id) => !byId.has(id))];
}

function generatorRequirementIds(catalog, generatorId, settings = {}) {
  return withRequiredComponents(catalog, requirementIdsForGenerator(plainObject(catalog.generatorRequirements), generatorId, settings));
}


// Free bytes where a folder is, or will be once it's created. Null if unknown.
async function freeBytesAt(folder) {
  if (!folder) return null;
  let current = path.resolve(String(folder));
  for (;;) {
    try {
      const { bavail, bsize } = await fs.statfs(current);
      return Number(bavail) * Number(bsize);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

// Bytes a pack takes on disk with the components it requires: a file the
// same as another's is linked to it where the disk allows, so it counts once.
function packInstallBytes(pack, catalog) {
  const ids = modelCatalog.packComponentIds(catalog, pack);
  return modelCatalog.uniqueBytes(modelCatalog.componentFiles(catalog, ids));
}

// What downloading a pack would still fetch: its own files and the shared
// components it requires, without what's already installed (or installed
// elsewhere with the same bytes, which is linked or copied instead).
function packDownloadPlan(pack, catalog, scannedComponents) {
  const readyPaths = new Set();
  const readyShas = new Set();
  const pins = new Map((catalog.components || []).flatMap((component) => (component.files || []).map((file) => [file.path, file])));
  for (const component of scannedComponents) {
    for (const file of component.files || []) {
      if (file.status !== "ready") continue;
      readyPaths.add(file.path);
      const sha = pins.get(file.path)?.sha256;
      if (sha) readyShas.add(sha);
    }
  }
  const plan = modelCatalog.downloadPlan(catalog, pack.components, {
    has: (file) => readyPaths.has(file.path) || readyShas.has(file.sha256),
  });
  return {
    componentIds: plan.componentIds,
    missingOwnBytes: plan.ownBytes,
    missingSharedBytes: plan.sharedBytes,
    missingBytes: plan.totalBytes,
  };
}

function insideFolder(filePath, folder) {
  if (!filePath || !String(folder || "").trim()) return false;
  const relative = path.relative(path.resolve(folder), path.resolve(filePath));
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Whether a pack can be downloaded: every component it needs is in a repo
// with a pinned revision (the old repo has its default), unless downloads are
// forced to another source (a local test server).
function packDownloadable(componentIds, catalog, settings = {}) {
  if (String(process.env.AUTOCHART_ASSETS_BASE_URL || settings.assetBaseUrl || "").trim()) return true;
  const byId = modelCatalog.componentsById(catalog);
  return componentIds.every((id) => {
    const repo = modelCatalog.componentRepo(byId.get(id));
    return repo === modelCatalog.LEGACY_REPO || Boolean(modelCatalog.repoBaseUrl(catalog, repo));
  });
}

// The models folder with its links followed, or "" when it isn't configured or
// there yet. Model folders are compared with it real to real, so a link above
// them (macOS's /var, a linked drive) doesn't read as a linked model.
async function resolvedModelsFolder(modelsFolder) {
  if (!String(modelsFolder || "").trim()) return "";
  try {
    return await fs.realpath(path.resolve(modelsFolder));
  } catch {
    return "";
  }
}

// Where a model folder in that folder stands: on disk as a real directory, a
// link (a development checkout's model folders are, and files somewhere else
// entirely), or not there at all.
async function modelFolderState(root, folder) {
  if (!root) return "missing";
  const folderPath = path.join(root, folder);
  let stat;
  try {
    stat = await fs.lstat(folderPath);
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return "linked";
  let real;
  try {
    real = await fs.realpath(folderPath);
  } catch {
    return "missing";
  }
  return insideFolder(real, root) ? "real" : "linked";
}

// A model folder that is there, whatever it links to: removal counts one as
// installed, so the bytes of what it needs don't count as freed.
async function folderPresent(root, folder) {
  if (!root) return false;
  try {
    return (await fs.stat(path.join(root, folder))).isDirectory();
  } catch {
    return false;
  }
}

// Whether a pack's models can be removed from Settings, the reason when they
// can't, and the bytes that removal gives back: what no model that stays has
// too (the same bytes linked or copied into another model's folder stay).
async function packRemovalInfo(pack, { catalog, root, presentIds, byId }) {
  const own = (Array.isArray(pack.components) ? pack.components : []).map((id) => byId.get(id)).filter(Boolean);
  const present = new Set(presentIds);
  const foldersOf = (component) => (modelCatalog.componentHasOwnFolder(component) ? [component.id] : modelCatalog.componentFolders(component));
  const folders = [...new Set(own.flatMap(foldersOf))];
  const states = [];
  for (const folder of folders) states.push(await modelFolderState(root, folder));
  const removable = states.includes("real") && !states.includes("linked");
  // Downloaded, but not as real folders in the models folder Autochart removes
  // from: a development checkout's model folders (links), or another folder.
  const installed = own.some((component) => present.has(component.id));
  const { removed, keep } = modelCatalog.componentsToRemove(catalog, own.map((component) => component.id), presentIds, { byId });
  return {
    removable,
    removeBlocked: installed && !removable ? "linked" : "",
    // Only what's here gives bytes back.
    freeBytes: modelCatalog.freedBytes(catalog, removed.filter((id) => present.has(id)), keep),
  };
}

function worstStatus(statuses) {
  if (statuses.includes("corrupt")) return "corrupt";
  if (statuses.includes("unsupported")) return "unsupported";
  if (statuses.includes("partial")) return "partial";
  if (statuses.includes("missing")) {
    return statuses.every((status) => status === "missing") ? "missing" : "partial";
  }
  if (statuses.every((status) => status === "ready")) return "ready";
  return "partial";
}

// The status of a model with the components it requires: worstStatus over
// all of them, except that a model whose own files aren't here at all is
// "missing" (a download, with its own size), even when the shared pieces it
// requires are installed for another model. Partial and repair are for a
// model's own files being partly there, or a damaged file.
function closureStatus(ownStatuses, statuses) {
  const status = statuses.length ? worstStatus(statuses) : "ready";
  if (status === "partial" && ownStatuses.length && ownStatuses.every((item) => item === "missing")) return "missing";
  return status;
}

function deriveCombinedStatus({
  platform = CURRENT_PLATFORM,
  arch = process.arch,
  generationReady = false,
  packStatus = "missing",
} = {}) {
  if (!runtimeSelection.isSupportedTarget(platform, arch)) return "unsupported";
  if (generationReady) return "ready";
  return ["corrupt", "partial", "missing"].includes(packStatus) ? packStatus : "missing";
}

function statusMessage(status, label) {
  if (status === "ready") return `${label} is ready.`;
  if (status === "missing") return `${label} is missing.`;
  if (status === "corrupt") return `${label} needs repair.`;
  if (status === "unsupported") return `${label} is not supported on this platform.`;
  return `${label} is partially installed.`;
}

async function scanComponent(
  component,
  roots,
  manifest,
  installedCatalogs,
  developmentAssetRoot = ""
) {
  if (!supportsCurrentPlatform(component)) {
    const architectures = runtimeSelection.architectureList(component);
    return {
      ...component,
      status: "unsupported",
      ready: false,
      message: architectures.length && !architectures.includes(process.arch)
        ? `${component.label} is not supported on ${CURRENT_PLATFORM} ${process.arch}.`
        : `${component.label} is not supported on ${CURRENT_PLATFORM}.`,
      files: [],
    };
  }

  const files = [];
  let hasInstallationFiles = false;
  const developmentModelsRoot = path.join(engineRootFromManifest(manifest), "models-onnx");
  for (const file of Array.isArray(component.files) ? component.files : []) {
    const fileRoots = [...roots];
    // A development checkout keeps the canonical bundled legal files under
    // engine/licenses while its large ONNX graphs live under
    // engine/models-onnx (often as symlinks). Installed builds must still
    // contain their verified copies under <modelsFolder>/licenses; main.cjs
    // supplies this extra root only when Electron is not packaged.
    if (file?.source === "bundled-license" && developmentAssetRoot) {
      uniquePush(fileRoots, developmentAssetRoot);
    }
    const inspected = await inspectFile(file, fileRoots, installedCatalogs);
    files.push(inspected);
    // A clean source checkout already has a model descriptor, and licenses are
    // shared between models, so another model's download installs them too.
    // Those verified files alone are not a partial model installation. Model
    // data and corrupt files still count for repair.
    const supportFile = inspected.status === "ready" && (
      (path.basename(file.path) === "manifest.json" &&
        inspected.resolvedPath === path.resolve(developmentModelsRoot, file.path)) ||
      file.source === "bundled-license"
    );
    if (inspected.status !== "missing" && !supportFile) hasInstallationFiles = true;
  }

  const artifactStatuses = files.map((file) => file.status);
  let noticeStatus = "ready";
  if (component.licenseNotice) {
    const noticePath = path.join(APP_ROOT, component.licenseNotice);
    const noticeReady = await fileExists(noticePath);
    noticeStatus = noticeReady ? "ready" : "missing";
    files.push({
      path: component.licenseNotice,
      resolvedPath: noticePath,
      status: noticeStatus,
      kind: "licenseNotice",
      message: noticeReady ? "License notice present." : "License notice is missing.",
    });
  }

  let artifactStatus = artifactStatuses.length ? worstStatus(artifactStatuses) : "ready";
  if (artifactStatus === "partial" && !hasInstallationFiles) artifactStatus = "missing";
  const status = artifactStatus === "ready" && noticeStatus !== "ready" ? "partial" : artifactStatus;
  return {
    ...component,
    status,
    ready: status === "ready",
    message: statusMessage(status, component.label),
    files,
  };
}

function normalizePathKey(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function componentFileKeys(component) {
  return (Array.isArray(component.files) ? component.files : [])
    .filter((file) => file?.path)
    .map((file) => normalizePathKey(file.path));
}

async function inferGeneratorModelFiles(generator, coveredKeys, roots, installedCatalogs) {
  const files = [];
  for (const modelPath of Object.values(plainObject(generator?.models))) {
    const key = normalizePathKey(modelPath);
    if (!key || coveredKeys.has(key)) continue;
    files.push(await inspectFile({ path: modelPath, size: 0, sha256: "" }, roots, installedCatalogs));
  }
  return files;
}

// Every file a model folder's manifest makes the engine read, relative to
// the folder: graphs and their device builds, stage files (tables, embeddings)
// and tokenizer files.
function manifestReferencedFiles(manifest) {
  const files = new Map();
  const add = (file, why) => {
    const name = String(file || "").trim();
    if (name && !files.has(name)) files.set(name, why);
  };
  for (const [key, graph] of Object.entries(plainObject(manifest?.graphs))) {
    add(graph?.file, `ONNX graph ${graph?.file} (${key})`);
    for (const file of Object.values(plainObject(graph?.deviceFiles))) add(file, `ONNX graph ${file} (${key})`);
  }
  const walk = (value, key = "") => {
    if (Array.isArray(value)) return value.forEach((item) => walk(item, key));
    if (!value || typeof value !== "object") return;
    for (const [name, item] of Object.entries(value)) {
      if (name === "file" && typeof item === "string") add(item, `Model file ${item}`);
      else if ((key === "tokenizer" || name === "tokenizer") && typeof item === "string") add(item, `Tokenizer file ${item}`);
      else walk(item, name === "tokenizer" ? "tokenizer" : name);
    }
  };
  walk(manifest?.stages);
  return files;
}

// Where an ONNX model folder (a part's or a component's) is: the models
// folders first, then engine/models-onnx in a development checkout.
async function findOnnxFolder(folderRel, roots, manifest) {
  const candidates = [];
  if (path.isAbsolute(folderRel)) {
    for (const candidate of runtimeSelection.executablePathCandidates(folderRel)) uniquePush(candidates, candidate);
  } else {
    const normalized = folderRel.replace(/\\/g, "/");
    for (const root of roots) uniquePush(candidates, path.join(root, normalized));
    uniquePush(candidates, path.join(engineRootFromManifest(manifest), "models-onnx", normalized));
  }
  for (const candidate of candidates) {
    try {
      if ((await fs.stat(candidate)).isDirectory()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return "";
}

// ONNX model folders need per-file inspection; inspectFile would mark the
// directory "ready". A part's folder and every component folder its manifest
// requires are checked: a folder the catalog pins is checked against its
// pinned file list (which names external .data files too), any other against
// the files its manifest references.
async function inferOnnxGeneratorFiles(generator, roots, manifest, catalog = {}) {
  const onnxModels = plainObject(generator?.models);
  const folderRel = String(onnxModels.onnxFolder || "").trim();
  if (!folderRel) return null;
  const pinned = catalogComponentsById(catalog);
  const present = (file, resolvedPath) => ({ path: file, resolvedPath, status: "ready", size: 0, message: `${file} is present.` });
  const missing = (file, resolvedPath, message) => ({ path: file, resolvedPath, status: "missing", size: 0, message });

  const files = [];
  const inspectFolder = async (id, label) => {
    const folder = await findOnnxFolder(id, roots, manifest);
    if (!folder) {
      files.push(missing(id, "", label === "part" ? `ONNX model folder ${id} is not installed.` : `Model files ${id} aren't installed.`));
      return null;
    }
    files.push(present(id, folder));
    const manifestPath = path.join(folder, "manifest.json");
    let folderManifest;
    try {
      folderManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      files.push(present(`${id}/manifest.json`, manifestPath));
    } catch {
      files.push(missing(`${id}/manifest.json`, manifestPath, `ONNX model manifest is missing under ${id}.`));
      return null;
    }
    const component = pinned.get(path.basename(id));
    const prefix = `${component?.id}/`;
    const pinnedFiles = component && component.repo && component.repo !== modelCatalog.LEGACY_REPO
      ? (component.files || []).filter((file) => file.source === "remote" && file.path.startsWith(prefix))
        .map((file) => [file.path.slice(prefix.length), `Model file ${file.path.slice(prefix.length)}`])
      : null;
    for (const [file, why] of pinnedFiles || manifestReferencedFiles(folderManifest)) {
      if (file === "manifest.json") continue;
      const filePath = path.join(folder, file);
      files.push(await fileExists(filePath) ? present(`${id}/${file}`, filePath) : missing(`${id}/${file}`, filePath, `${why} is missing.`));
    }
    return folderManifest;
  };

  const partManifest = await inspectFolder(folderRel, "part");
  if (!partManifest) return files;
  for (const id of Array.isArray(partManifest.components) ? partManifest.components : []) {
    await inspectFolder(String(id || "").trim(), "component");
  }
  return files;
}

// ownIds: the components that are the model itself (not the shared ones it
// requires). ownFolder: its ONNX folder, whose inferred files are its own too.
function summarizeGeneratorStatus(requirements, inferredFiles, { ownIds = [], ownFolder = "" } = {}) {
  const statuses = [
    ...requirements.map((component) => component.status),
    ...inferredFiles.map((file) => file.status),
  ];
  const own = new Set(ownIds);
  const folderKey = normalizePathKey(ownFolder);
  const ownStatuses = [
    ...requirements.filter((component) => own.has(component.id)).map((component) => component.status),
    ...(folderKey
      ? inferredFiles.filter((file) => {
        const key = normalizePathKey(file.path);
        return key === folderKey || key.startsWith(`${folderKey}/`);
      }).map((file) => file.status)
      : []),
  ];
  const status = closureStatus(ownStatuses, statuses);
  const failedComponent = requirements.find((component) => component.status !== "ready");
  const failedFile = inferredFiles.find((file) => file.status !== "ready");
  let message = "Generator is ready.";
  if (failedComponent) {
    if (failedComponent.status === "unsupported") {
      message = failedComponent.message || `${failedComponent.label} is not supported on this platform.`;
    } else if (failedComponent.status === "corrupt") {
      message = `${failedComponent.label} has a damaged file. Repair it in Settings.`;
    } else {
      message = `${failedComponent.label} isn't downloaded. Download it in Settings.`;
    }
  } else if (failedFile) {
    message = "A model file is missing. Download the model again in Settings.";
  }
  return {
    status,
    ready: status === "ready",
    message,
  };
}

async function buildGeneratorReadiness({ manifest, catalog, componentsById, roots, installedCatalogs, settings = {} }) {
  const generatorRequirements = plainObject(catalog.generatorRequirements);
  const generators = Array.isArray(manifest?.generators) ? manifest.generators : [];
  const defaultRequirementId = catalog.defaults?.generatorId || "";
  const readiness = {};
  for (const generator of generators) {
    let requirementIds = requirementIdsForGenerator(generatorRequirements, generator.id, settings);
    if (
      !requirementIds.length &&
      generator.discovered &&
      defaultRequirementId &&
      defaultRequirementId !== generator.id
    ) {
      requirementIds = requirementIdsForGenerator(generatorRequirements, defaultRequirementId, settings);
    }
    const ownIds = requirementIds;
    requirementIds = withRequiredComponents(catalog, requirementIds);
    const requirements = requirementIds
      .map((id) => componentsById[id])
      .filter(Boolean);
    const coveredKeys = new Set(requirements.flatMap(componentFileKeys));
    const onnxModels = plainObject(generator.models);
    const inferredFiles = onnxModels.onnxFolder
      ? await inferOnnxGeneratorFiles(generator, roots, manifest, catalog)
      : await inferGeneratorModelFiles(generator, coveredKeys, roots, installedCatalogs);
    readiness[generator.id] = {
      generatorId: generator.id,
      requiredComponentIds: requirementIds,
      components: requirements.map((component) => ({
        id: component.id,
        label: component.label,
        kind: component.kind,
        status: component.status,
        ready: component.ready,
        message: component.message,
      })),
      inferredFiles,
      ...summarizeGeneratorStatus(requirements, inferredFiles, { ownIds, ownFolder: String(onnxModels.onnxFolder || "") }),
    };
  }
  return readiness;
}

function catalogComponentsById(catalog = {}) {
  return new Map((Array.isArray(catalog.components) ? catalog.components : []).map((component) => [component.id, component]));
}

function timingOptionComponentIds(catalog = {}) {
  const ids = new Set();
  for (const option of Array.isArray(catalog.timingOptions) ? catalog.timingOptions : []) {
    for (const id of Array.isArray(option.componentIds) ? option.componentIds : []) ids.add(id);
  }
  return ids;
}

function timingDetectorFromGeneration(generation = {}) {
  const controls = plainObject(generation.controls);
  const resolved = plainObject(generation.resolved);
  return String(resolved.timingDetector || controls.timingDetector || "").trim();
}

function requirementIdsForGeneration(catalog = {}, generatorId, generation = {}, settings = {}) {
  const base = generatorRequirementIds(catalog, generatorId, settings);
  const timingDetector = timingDetectorFromGeneration(generation);
  if (!timingDetector) return base;

  const timingOption = (Array.isArray(catalog.timingOptions) ? catalog.timingOptions : [])
    .find((option) => option.id === timingDetector);
  if (!timingOption) return base;

  const timingComponentIds = timingOptionComponentIds(catalog);
  const next = base.filter((id) => !timingComponentIds.has(id));
  for (const id of Array.isArray(timingOption.componentIds) ? timingOption.componentIds : []) {
    if (!next.includes(id)) next.push(id);
  }
  return withRequiredComponents(catalog, next);
}

function requirementIdsForCommand(catalog = {}, generatorId, { command = "generate", generation = {}, settings = {} } = {}) {
  const ids = command === "generate"
    ? requirementIdsForGeneration(catalog, generatorId, generation, settings)
    : generatorRequirementIds(catalog, generatorId, settings);
  if (command !== "prepare-demucs") return ids;

  const componentsById = catalogComponentsById(catalog);
  return ids.filter((id) => {
    const kind = componentsById.get(id)?.kind;
    return kind === "runtime" || kind === "audio-separation-model";
  });
}

function readinessForRequirements(scan = {}, catalog = {}, generatorId, requirementIds, settings = {}) {
  const scannedComponents = new Map((Array.isArray(scan.components) ? scan.components : []).map((component) => [component.id, component]));
  const catalogComponents = catalogComponentsById(catalog);
  const requirements = (Array.isArray(requirementIds) ? requirementIds : [])
    .map((id) => scannedComponents.get(id) || {
      ...(catalogComponents.get(id) || { id, label: id, kind: "component" }),
      status: "missing",
      ready: false,
      message: `${catalogComponents.get(id)?.label || id} is missing.`,
    });
  const inferredFiles = scan.generatorReadiness?.[generatorId]?.inferredFiles || [];
  return {
    generatorId,
    requiredComponentIds: requirementIds,
    components: requirements.map((component) => ({
      id: component.id,
      label: component.label,
      kind: component.kind,
      status: component.status,
      ready: component.ready,
      message: component.message,
    })),
    inferredFiles,
    ...summarizeGeneratorStatus(requirements, inferredFiles, {
      ownIds: requirementIdsForGenerator(plainObject(catalog.generatorRequirements), generatorId, settings),
    }),
  };
}

function readinessForCommand(scan = {}, catalog = {}, generatorId, options = {}) {
  const settings = options.settings || scan.settings || {};
  return readinessForRequirements(
    scan,
    catalog,
    generatorId,
    requirementIdsForCommand(catalog, generatorId, { ...options, settings }),
    settings
  );
}

function decorateManifest(manifest, scan) {
  const generatorReadiness = plainObject(scan?.generatorReadiness);
  const generators = (Array.isArray(manifest?.generators) ? manifest.generators : []).map((generator) => {
    const setup = generatorReadiness[generator.id] || {
      status: "missing",
      ready: false,
      message: "Generator setup has not been scanned.",
    };
    return {
      ...generator,
      setup,
    };
  });
  const status = scan?.combinedStatus || (scan?.generationReady ? "ready" : "missing");
  return {
    ...manifest,
    generators,
    supportedPlatform: scan?.supportedPlatform !== false,
    setup: {
      ready: Boolean(scan?.generationReady),
      setupComplete: Boolean(scan?.settings?.setupComplete),
      standardReady: Boolean(scan?.standardPack?.ready),
      status,
      message: status === "unsupported"
        ? scan?.message || runtimeSelection.unsupportedTargetMessage(scan?.platform, scan?.arch)
        : scan?.generationReady
          ? "At least one generator is ready."
          : "Chart generation needs setup.",
      scan,
    },
  };
}

function generatorFailureMessage(generatorId, scan) {
  if (scan?.supportedPlatform === false || scan?.combinedStatus === "unsupported") {
    return scan?.message || runtimeSelection.unsupportedTargetMessage(scan?.platform, scan?.arch);
  }
  const setup = scan?.generatorReadiness?.[generatorId];
  if (!setup) return "Chart generation needs setup before this generator can run.";
  return setup.ready ? "" : setup.message || "Chart generation needs setup before this generator can run.";
}

function assertSetupReadyForCompletion(scan) {
  if (scan?.supportedPlatform === false || scan?.combinedStatus === "unsupported") {
    throw new Error(scan?.message || runtimeSelection.unsupportedTargetMessage(scan?.platform, scan?.arch));
  }
  if (!scan?.generationReady) {
    throw new Error(
      "Download and verify Autochart's chart generation package before continuing."
    );
  }
  return scan;
}

async function scanModelSetup(options = {}) {
  try {
    return await scanModelSetupOnce(options);
  } finally {
    await flushDigestCache();
  }
}

async function scanModelSetupOnce({
  settings = {},
  manifest = null,
  catalog = null,
  developmentAssetRoot = "",
} = {}) {
  const loadedManifest = manifest || (await loadManifest());
  const loadedCatalog = catalog || (await loadCatalog(loadedManifest));
  const supportedPlatform = runtimeSelection.isSupportedTarget(CURRENT_PLATFORM, process.arch);
  if (!supportedPlatform) {
    const message = runtimeSelection.unsupportedTargetMessage(CURRENT_PLATFORM, process.arch);
    const generators = Array.isArray(loadedManifest?.allGenerators)
      ? loadedManifest.allGenerators
      : Array.isArray(loadedManifest?.generators)
        ? loadedManifest.generators
        : [];
    const generatorReadiness = Object.fromEntries(generators.map((generator) => [
      generator.id,
      {
        generatorId: generator.id,
        requiredComponentIds: [],
        components: [],
        inferredFiles: [],
        status: "unsupported",
        ready: false,
        message,
      },
    ]));
    return {
      schemaVersion: 1,
      scannedAt: Date.now(),
      platform: CURRENT_PLATFORM,
      arch: process.arch,
      platformLabel: runtimeSelection.platformLabel(CURRENT_PLATFORM),
      supportedPlatform: false,
      combinedStatus: "unsupported",
      message,
      settings,
      catalog: {
        schemaVersion: loadedCatalog.schemaVersion,
        updatedAt: loadedCatalog.updatedAt,
        channel: loadedCatalog.channel,
        defaults: loadedCatalog.defaults || {},
      },
      sourceRoots: [],
      components: [],
      packs: [],
      standardPack: null,
      generatorReadiness,
      readyGeneratorIds: [],
      generationReady: false,
    };
  }
  const roots = rootCandidates(settings, loadedManifest);
  const installedCatalogs = await loadInstalledCatalogs(roots);
  const components = [];
  const catalogComponents = (Array.isArray(loadedCatalog.components) ? loadedCatalog.components : [])
    .filter((component) => runtimeSelection.supportsPlatform(component, CURRENT_PLATFORM));
  for (const component of catalogComponents) {
    components.push(await scanComponent(
      component,
      roots,
      loadedManifest,
      installedCatalogs,
      developmentAssetRoot
    ));
  }
  const componentsById = Object.fromEntries(components.map((component) => [component.id, component]));
  const catalogById = modelCatalog.componentsById(loadedCatalog);
  const listedPacks = (Array.isArray(loadedCatalog.packs) ? loadedCatalog.packs : [])
    .filter((pack) => runtimeSelection.supportsPlatformAndArchitecture(pack, CURRENT_PLATFORM, process.arch));
  // What Settings can offer to remove for each pack: whether its model folders
  // are real folders in the models folder, and what removing it gives back.
  const removalRoot = await resolvedModelsFolder(settings.modelsFolder);
  // What's here: a component with any of its own files, and a model folder that
  // is there even without them, a linked one too, as removal counts them.
  const presentIds = [];
  for (const component of components) {
    if (component.status !== "missing" && component.status !== "unsupported") {
      presentIds.push(component.id);
      continue;
    }
    if (component.status === "missing" && modelCatalog.componentHasOwnFolder(component) && await folderPresent(removalRoot, component.id)) {
      presentIds.push(component.id);
    }
  }
  const removalByPack = new Map();
  for (const pack of listedPacks) {
    removalByPack.set(pack.id, await packRemovalInfo(pack, {
      catalog: loadedCatalog,
      root: removalRoot,
      presentIds,
      byId: catalogById,
    }));
  }
  const packs = listedPacks.map((pack) => {
    const packComponents = (Array.isArray(pack.components) ? pack.components : [])
      .map((id) => componentsById[id])
      .filter(Boolean);
    // Ready only with the components it requires.
    const plan = packDownloadPlan(pack, loadedCatalog, components);
    const neededComponents = plan.componentIds.map((id) => componentsById[id]).filter(Boolean);
    const status = packComponents.length
      ? closureStatus(packComponents.map((component) => component.status), neededComponents.map((component) => component.status))
      : "missing";
    const removal = removalByPack.get(pack.id) || { removable: false, removeBlocked: "", freeBytes: 0 };
    return {
      ...pack,
      ...plan,
      installBytes: packInstallBytes(pack, loadedCatalog),
      downloadable: packDownloadable(plan.componentIds, loadedCatalog, settings),
      // Every downloaded model can be removed from Settings, the old repo's
      // ones too (what another model uses stays). A model whose folder a
      // development checkout provides stays as it is: removeBlocked says why.
      removable: removal.removable,
      removeBlocked: removal.removeBlocked,
      freeBytes: removal.freeBytes,
      status,
      ready: status === "ready",
      components: packComponents.map((component) => ({
        id: component.id,
        label: component.label,
        status: component.status,
        ready: component.ready,
      })),
    };
  });
  const generatorReadiness = await buildGeneratorReadiness({
    manifest: loadedManifest,
    catalog: loadedCatalog,
    componentsById,
    roots,
    installedCatalogs,
    settings,
  });
  const readyGeneratorIds = Object.values(generatorReadiness)
    .filter((setup) => setup.ready)
    .map((setup) => setup.generatorId);
  const standardPack = runtimeSelection.selectPack(packs, loadedCatalog, settings, { platform: CURRENT_PLATFORM });

  const generationReady = readyGeneratorIds.length > 0;
  return {
    schemaVersion: 1,
    scannedAt: Date.now(),
    platform: CURRENT_PLATFORM,
    arch: process.arch,
    platformLabel: runtimeSelection.platformLabel(CURRENT_PLATFORM),
    supportedPlatform: true,
    combinedStatus: deriveCombinedStatus({
      generationReady,
      packStatus: standardPack?.status || "missing",
    }),
    settings,
    catalog: {
      schemaVersion: loadedCatalog.schemaVersion,
      updatedAt: loadedCatalog.updatedAt,
      channel: loadedCatalog.channel,
      defaults: loadedCatalog.defaults || {},
    },
    sourceRoots: roots,
    components,
    packs,
    standardPack,
    generatorReadiness,
    readyGeneratorIds,
    generationReady,
    modelsFolderFreeBytes: await freeBytesAt(settings.modelsFolder),
  };
}

module.exports = {
  assertSetupReadyForCompletion,
  clearDigestCache,
  decorateManifest,
  setDigestCacheFile,
  deriveCombinedStatus,
  generatorFailureMessage,
  readinessForCommand,
  requirementIdsForCommand,
  requirementIdsForGeneration,
  loadCatalog,
  rootCandidates,
  scanModelSetup,
};
