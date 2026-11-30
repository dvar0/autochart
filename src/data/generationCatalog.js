import catalog from "../../engine/catalog.json" with { type: "json" };
import engineManifest from "../../engine/manifest.json" with { type: "json" };
import { downloadPlan } from "../../shared/modelCatalog.js";

const standardPack = Array.isArray(catalog.packs)
  ? catalog.packs.find((pack) => pack.id === catalog.defaults?.packId)
  : null;

export const STANDARD_PACK_DOWNLOAD_BYTES = Number(standardPack?.downloadBytes) || 0;

// Decimal units, like the download pages and the install docs.
export function formatSize(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1000 && unit < units.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  const digits = amount >= 10 || unit === 0 ? 0 : 1;
  return `${amount.toFixed(digits)} ${units[unit]}`;
}

export function generationDownloadSize(pack) {
  return formatSize(pack?.downloadBytes ?? STANDARD_PACK_DOWNLOAD_BYTES);
}

export function packDownloadSizeById(packId) {
  const pack = Array.isArray(catalog.packs) ? catalog.packs.find((item) => item.id === packId) : null;
  return formatSize(pack?.downloadBytes);
}

export function readyFilePathsFromSetup(setup) {
  const ready = new Set();
  for (const component of Array.isArray(setup?.components) ? setup.components : []) {
    for (const file of Array.isArray(component?.files) ? component.files : []) {
      if (file?.status === "ready" && file.path) ready.add(file.path);
    }
  }
  return ready;
}

// Total bytes left to fetch for one or more packs combined, counting shared
// audio components (and files already installed in setup) only once.
export function setupDownloadBytes(packIds = [], readyPaths = new Set()) {
  const packs = Array.isArray(catalog.packs) ? catalog.packs : [];
  const componentIds = [];
  for (const id of Array.isArray(packIds) ? packIds : []) {
    const pack = packs.find((item) => item.id === id);
    for (const componentId of Array.isArray(pack?.components) ? pack.components : []) {
      if (!componentIds.includes(componentId)) componentIds.push(componentId);
    }
  }
  if (!componentIds.length) return 0;
  return downloadPlan(catalog, componentIds, {
    has: (file) => Boolean(file?.path && readyPaths.has(file.path)),
  }).totalBytes;
}

// What downloading a pack would still fetch, from the scan: its own files and
// the shared components (stem model, beat finder) not in yet, apart; once one
// part is in, the next shows only its own. { own, shared } as text, "" for none.
export function packDownloadSizes(pack) {
  if (pack?.missingOwnBytes == null) return { own: generationDownloadSize(pack), shared: "" };
  return { own: formatSize(pack.missingOwnBytes), shared: formatSize(pack.missingSharedBytes) };
}

// The pack that brings a component a generator's model can use but doesn't
// need (Beat This for the newer models, where the Diffusion beat finder is
// the one they come with), or "" when the model has it already or can't use it.
export function optionalPackFor(generatorId, componentId) {
  const components = Array.isArray(catalog.components) ? catalog.components : [];
  const model = components.find((component) => (component.generatorIds || []).includes(generatorId));
  if (!(model?.optionalRequires || []).includes(componentId)) return "";
  const pack = (catalog.packs || []).find((item) => (item.components || []).length === 1 && item.components[0] === componentId);
  return pack?.id || "";
}

// The Beat This beat finder's pack for a model that only borrows it ("" for
// one that has its own).
export function beatThisPackFor(generatorId) {
  return optionalPackFor(generatorId, String(engineManifest.sharedComponents?.beatThis || ""));
}
