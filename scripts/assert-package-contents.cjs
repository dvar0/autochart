"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  assertPinnedFileSync,
  manifest,
  sha256FileSync,
  targetArch,
  targetSpecification,
} = require("./verify-runtime-artifacts.cjs");
const {
  ALLOWED_DLLS: VC_RUNTIME_DLLS,
  verifyLoadedVcRuntimeDlls,
  verifyPackagedVcRuntime,
} = require("./vc-runtime.cjs");

const NODE_VERSION = manifest.node.version;
const PROJECT_ROOT = path.join(__dirname, "..");
const TAR_BUNDLE_COMPONENTS = [
  { name: "tar", version: "8.1.5", license: "BlueOak-1.0.0", packagePath: "node_modules/tar/package.json" },
];

function assertPackageMetadata(packagePath, expected, label) {
  const metadata = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  for (const field of ["name", "version", "license"]) {
    if (metadata[field] !== expected[field]) {
      throw new Error(
        `${label} ${field} mismatch: expected ${expected[field]}, received ${metadata[field] || "missing"}.`
      );
    }
  }
}

function assertExactCopy(sourcePath, destinationPath, label) {
  const sourceStat = fs.lstatSync(sourcePath);
  assertPinnedFileSync(destinationPath, {
    size: sourceStat.size,
    sha256: sha256FileSync(sourcePath),
  }, label);
}

function assertBundledLicenses(appDir) {
  const catalog = JSON.parse(fs.readFileSync(path.join(appDir, "engine", "catalog.json"), "utf8"));
  const bundledLicenses = [];
  for (const component of Array.isArray(catalog.components) ? catalog.components : []) {
    for (const file of Array.isArray(component.files) ? component.files : []) {
      if (file?.source === "bundled-license") bundledLicenses.push(file);
    }
  }
  if (!bundledLicenses.length) {
    throw new Error("Engine catalog does not pin any bundled licenses.");
  }
  for (const file of bundledLicenses) {
    const name = path.posix.basename(String(file.path || ""));
    if (!/^licenses\/[^/\\]+$/.test(String(file.path || "")) || name === "." || name === "..") {
      throw new Error(`Bundled license path is not a licenses/ file: ${file.path}`);
    }
    const expected = { size: file.size, sha256: file.sha256 };
    assertPinnedFileSync(
      path.join(PROJECT_ROOT, "engine", "licenses", name),
      expected,
      `Checkout bundled license ${file.path}`
    );
    assertPinnedFileSync(
      path.join(appDir, "engine", "licenses", name),
      expected,
      `Packaged bundled license ${file.path}`
    );
  }
}

function walkFiles(root) {
  const files = [];
  function visit(relativeDir) {
    const directory = path.join(root, relativeDir);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = path.join(relativeDir, entry.name).split(path.sep).join("/");
      const absolute = path.join(root, relative);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`Packaged content must not contain symlinks: ${relative}`);
      if (stat.isDirectory()) visit(relative);
      else if (stat.isFile()) files.push(relative);
      else throw new Error(`Unsupported packaged filesystem entry: ${relative}`);
    }
  }
  visit("");
  return files.sort();
}

const VITE_ASSET_PATTERN =
  /^dist\/assets\/(?:index|note-cap|VideoExportSheet|(?:baloo-2|inter|jetbrains-mono)-latin-(?:400|500|600|700|800)(?:-normal|-italic)?)-[A-Za-z0-9_-]{8,64}\.(?:js|css|woff2|woff|ttf|png|svg|webp|wasm)$/;

function isAllowedViteAsset(relative) {
  return VITE_ASSET_PATTERN.test(relative);
}
const PACKAGED_DIST_ROOT_FILES = new Set([
  "dist/index.html",
  "dist/app-icon.svg",
  "dist/app-icon.png",
]);

function isAllowedPackagedDistFile(relative) {
  return PACKAGED_DIST_ROOT_FILES.has(relative) || isAllowedViteAsset(relative);
}

function resolvePackagedDistReference(fromRelative, reference, appDir) {
  const raw = String(reference || "").trim().split(/[?#]/, 1)[0];
  if (!raw || raw.startsWith("data:") || raw.startsWith("http:") || raw.startsWith("https:")) return null;
  const withoutLeadingSlash = raw.replace(/^\/+/, "");
  const candidate = path.posix.normalize(
    withoutLeadingSlash.startsWith("dist/")
      ? withoutLeadingSlash
      : path.posix.join(path.posix.dirname(fromRelative), withoutLeadingSlash)
  );
  if (!candidate.startsWith("dist/") || candidate.includes("/../") || candidate === "dist/") return null;
  const absolute = path.join(appDir, ...candidate.split("/"));
  return fs.existsSync(absolute) && fs.lstatSync(absolute).isFile() ? candidate : null;
}
function collectPackagedDistAllowlist(appDir) {
  const required = new Set(PACKAGED_DIST_ROOT_FILES);
  const queue = [...required];
  while (queue.length) {
    const relative = queue.shift();
    if (relative.toLowerCase().endsWith(".map")) {
      throw new Error(`Packaged dist source maps are forbidden: ${relative}`);
    }
    const absolute = path.join(appDir, ...relative.split("/"));
    if (!fs.existsSync(absolute)) {
      throw new Error(`Packaged dist output is missing required file: ${relative}`);
    }
    let source;
    try {
      source = fs.readFileSync(absolute, "utf8");
    } catch {
      continue;
    }
    const references = new Set();
    const referencePattern = /(?:src|href)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^"')\s]+)|["'`](\/?(?:assets|app-icon\.)[^"'`]+)["'`]|import\(\s*["'`](\.\/[^"'`]+)["'`]/gi;
    for (const match of source.matchAll(referencePattern)) {
      const reference = match[1] || match[2] || match[3] || match[4];
      const resolved = resolvePackagedDistReference(relative, reference, appDir);
      if (resolved && !isAllowedPackagedDistFile(resolved)) {
        throw new Error(`Unexpected packaged dist file: ${resolved}`);
      }
      if (resolved) references.add(resolved);
    }
    for (const resolved of references) {
      if (!required.has(resolved)) {
        required.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return required;
}

function findResourcesDir(appOutDir) {
  const direct = path.join(appOutDir, "resources");
  if (fs.existsSync(path.join(direct, "app", "package.json"))) return direct;
  for (const entry of fs.readdirSync(appOutDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".app")) continue;
    const candidate = path.join(appOutDir, entry.name, "Contents", "Resources");
    if (fs.existsSync(path.join(candidate, "app", "package.json"))) return candidate;
  }
  throw new Error(`Could not locate unpacked app resources under ${appOutDir}`);
}

function isAllowedAppFile(relative, platform, arch, distAllowlist = new Set()) {
  const exact = new Set([
    "LICENSE",
    "LICENSE-MODELS.md",
    "NOTICE",
    "package.json",
    "config/supported-targets.json",
    "config/supported-targets.cjs",
    "engine/catalog.json",
    "engine/manifest.json",
    "config/human-labels.json",
    "shared/chartWriter.js",
    "shared/generatedVersion.js",
    "shared/chartProvenance.js",
    "shared/finalSlots.js",
    "shared/projectFile.js",
    "shared/chartDelay.js",
    "shared/timingSignature.js",
    "shared/librarySummary.js",
    "shared/partTake.js",
    "shared/takeMerge.js",
    "shared/partTracks.js",
    "shared/songIni.js",
    "shared/exportIdentity.js",
    "shared/jaLyrics.js",
    "shared/chartMidi.js",
    "shared/vocalsExport.js",
    "shared/stemSplit.js",
    "shared/stemTables.js",
    "shared/modelCatalog.js",
    "shared/usageEvents.js",
    "shared/usageFields.js",
    "shared/feedbackAsk.js",
    "shared/starPowerRules.js",
    "shared/rbStfs.js",
    "shared/rbRba.js",
    "shared/rbDta.js",
    "shared/rbMogg.js",
    "shared/rbMilo.js",
    "shared/rbMidi.js",
    "shared/rbVenue.js",
    "shared/fiveLaneDrums.js",
    "shared/rbLipsync.js",
    "shared/rbTex.js",
    "shared/rbSong.js",
    "shared/realStems.js",
    "shared/sng.js",
    "engine/lib/generationStages.cjs",
    "engine/lib/chartTiming.mjs",
    "engine/lib/transcriberSettings.mjs",
    "engine/lib/finishProcess.cjs",
    "engine/lib/onnx/package.json",
    "engine/licenses/apache-2.0.txt",
    "engine/licenses/beat-this-mit.txt",
    "engine/licenses/cc-by-nc-4.0.txt",
    "engine/licenses/cc-by-nc-sa-4.0.txt",
    "engine/licenses/demucs-mit.txt",
    "engine/licenses/fretformer-2-attribution.txt",
    "engine/licenses/fretformer-3-model-license-1.0.txt",
    "engine/licenses/fretformer-3-notice.txt",
    "engine/licenses/model-components-attribution.txt",
    "engine/licenses/model-pack-attribution.txt",
    "engine/licenses/msst-mit.txt",
    "docs/blueoak-1.0.0.txt",
    "docs/lgpl-2.1.txt",
    "docs/gpl-2.0.txt",
    "docs/xiph-bsd.txt",
    "docs/libvpx-bsd.txt",
    "docs/dav1d-bsd.txt",
    "docs/svt-av1-clear-bsd.txt",
    "docs/aom-patent-1.0.txt",
    "docs/lgpl-3.0.txt",
    "docs/gpl-3.0.txt",
    "docs/moonscraper-bsd.txt",
    "docs/apache-2.0.txt",
    "docs/mpl-2.0.txt",
    "docs/ipadic.txt",
    "node_modules/kuromoji/package.json",
    "node_modules/kuromoji/LICENSE-2.0.txt",
    "node_modules/doublearray/package.json",
    "node_modules/doublearray/LICENSE.txt",
    "node_modules/doublearray/doublearray.js",
    "node_modules/async/package.json",
    "node_modules/async/dist/async.js",
    "node_modules/wanakana/package.json",
    "node_modules/wanakana/LICENSE",
    "node_modules/wanakana/cjs/index.js",
    "docs/onnxruntime-third-party-notices.txt",
    "docs/third-party-notices.md",
    "docs/privacy.md",
    "docs/release-notes.md",
    "docs/install.md",
    "node_modules/onnxruntime-node/package.json",
    "node_modules/onnxruntime-common/package.json",
    "node_modules/onnxruntime-common/dist/cjs/package.json",
    "node_modules/tar/package.json",
    "node_modules/tar/dist/commonjs/server/index.min.js",
    "node_modules/tar/dist/commonjs/package.json",
    "node_modules/yauzl/package.json",
    "node_modules/yauzl/index.js",
    "node_modules/yauzl/fd-slicer.js",
    "node_modules/yauzl/crc32.js",
    "node_modules/pend/package.json",
    "node_modules/pend/index.js",
  ]);
  if (exact.has(relative)) return true;
  if (relative.startsWith("dist/")) return isAllowedPackagedDistFile(relative) && distAllowlist.has(relative);
  if (/^electron\/[^/]+\.(?:cjs|mjs)$/.test(relative)) return true;
  if (/^engine\/bin\/[^/]+\.cjs$/.test(relative)) return true;
  if (/^engine\/lib\/onnx\/[^/]+\.(?:cjs|mjs)$/.test(relative)) return true;
  if (/^node_modules\/onnxruntime-node\/dist\/[^/]+\.js$/.test(relative)) return true;
  if (/^node_modules\/kuromoji\/src\/.+\.js$/.test(relative)) return true;
  if (/^node_modules\/kuromoji\/dict\/[^/]+\.dat\.gz$/.test(relative)) return true;
  if (/^node_modules\/onnxruntime-common\/dist\/cjs\/[^/]+\.js$/.test(relative)) return true;
  if (relative.startsWith(`node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/`)) {
    const name = path.posix.basename(relative);
    if (/^(?:msvcp140|vcruntime140|concrt140|vccorlib140)/i.test(name)) {
      return platform === "win32" && arch === "x64" &&
        relative === `node_modules/onnxruntime-node/bin/napi-v6/win32/x64/${name}` &&
        VC_RUNTIME_DLLS.includes(name.toLowerCase());
    }
    return true;
  }
  return false;
}

// Every file the packaged main process, preload and engine load by a relative
// path must be in package.json build.files and in the allowlist above, or the
// installed app fails at launch with "Cannot find module".
const PACKAGED_ENTRY_POINTS = ["electron/main.cjs", "electron/preload.cjs"];
const RELATIVE_REFERENCE_PATTERNS = [
  /\brequire\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*\)/g,
  /\bimport\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*\)/g,
  /\b(?:import|export)\s[^"'`;]*?\bfrom\s*["'`](\.{1,2}\/[^"'`]+)["'`]/g,
  /\bimport\s*["'`](\.{1,2}\/[^"'`]+)["'`]/g,
  /new URL\(\s*["'`](\.{1,2}\/[^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g,
  /path\.join\(\s*__dirname\s*,\s*["'`]([^"'`/][^"'`]*\.(?:cjs|mjs|js))["'`]\s*\)/g,
];

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function resolveRelativeModule(root, fromRelative, specifier) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelative), specifier));
  const candidates = [base, `${base}.cjs`, `${base}.mjs`, `${base}.js`, `${base}.json`];
  for (const candidate of candidates) {
    const absolute = path.join(root, candidate);
    if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) return [candidate];
  }
  const directory = path.join(root, base);
  if (fs.existsSync(directory) && fs.statSync(directory).isDirectory()) {
    const packagePath = `${base}/package.json`;
    let main = "index.js";
    if (fs.existsSync(path.join(root, packagePath))) {
      main = JSON.parse(fs.readFileSync(path.join(root, packagePath), "utf8")).main || main;
    }
    const resolved = resolveRelativeModule(root, `${base}/package.json`, `./${main}`);
    return fs.existsSync(path.join(root, packagePath)) ? [packagePath, ...resolved] : resolved;
  }
  return [base];
}

function packagedEntryPoints(root) {
  const entries = [...PACKAGED_ENTRY_POINTS];
  const engineManifest = JSON.parse(fs.readFileSync(path.join(root, "engine", "manifest.json"), "utf8"));
  for (const value of Object.values(engineManifest.entry || {}).flat()) {
    const match = /^\{engineRoot\}\/(.+)$/.exec(String(value));
    if (match) entries.push(`engine/${match[1]}`);
  }
  return entries;
}

function collectPackagedSourceGraph(root = PROJECT_ROOT) {
  const seen = new Set();
  const edges = [];
  const queue = packagedEntryPoints(root);
  while (queue.length) {
    const relative = queue.shift();
    if (seen.has(relative)) continue;
    seen.add(relative);
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute) || !/\.(?:cjs|mjs|js)$/.test(relative)) continue;
    const source = stripComments(fs.readFileSync(absolute, "utf8"));
    for (const pattern of RELATIVE_REFERENCE_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        const specifier = match[1].startsWith(".") ? match[1] : `./${match[1]}`;
        for (const target of resolveRelativeModule(root, relative, specifier)) {
          edges.push({ from: relative, to: target });
          queue.push(target);
        }
      }
    }
  }
  return { files: [...seen].sort(), edges };
}

function assertPackagedSourceGraph(root = PROJECT_ROOT, buildFiles = null) {
  const sourcePackage = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const patterns = buildFiles || sourcePackage.build?.files || [];
  const { minimatch } = require("minimatch");
  const included = patterns.filter((pattern) => !pattern.startsWith("!"));
  const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  const inBuildFiles = (relative) =>
    included.some((pattern) => minimatch(relative, pattern, { dot: true })) &&
    !excluded.some((pattern) => minimatch(relative, pattern, { dot: true }));
  const problems = [];
  const { files, edges } = collectPackagedSourceGraph(root);
  for (const { from, to } of edges) {
    if (to.startsWith("../") || path.isAbsolute(to)) {
      problems.push(`${from} loads ${to}, outside the app`);
    } else if (!fs.existsSync(path.join(root, to))) {
      problems.push(`${from} loads ${to}, which does not exist`);
    } else if (!inBuildFiles(to)) {
      problems.push(`${from} loads ${to}, which is not in package.json build.files`);
    } else if (!isAllowedAppFile(to, "linux", "x64")) {
      problems.push(`${from} loads ${to}, which is not in the packaged file allowlist`);
    }
  }
  if (problems.length) {
    throw new Error(`Packaged app would miss files it loads:\n${[...new Set(problems)].join("\n")}`);
  }
  return files;
}

function assertCommand(executable, args, expectedText, label) {
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 30_000 });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
  if (result.status !== 0 || (expectedText && !output.includes(expectedText))) {
    throw new Error(`${label} failed (exit ${result.status}): ${output || result.error?.message || "no output"}`);
  }
}

function assertPinnedExecutable({ filePath, expected, label, platform, arch, phase, versionArgs, versionText }) {
  try {
    assertPinnedFileSync(filePath, expected, label);
    return "exact pinned bytes";
  } catch (pinnedError) {
    if (platform !== "darwin" || phase !== "post-sign") throw pinnedError;
    if (process.platform !== "darwin" || arch !== process.arch) {
      throw new Error(
        `${label} differs from its pinned pre-sign bytes, and its macOS signature cannot be verified on ` +
        `${process.platform}-${process.arch}. Original error: ${pinnedError.message}`
      );
    }
    assertCommand("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", filePath], null, `${label} code signature`);
    assertCommand(filePath, versionArgs, versionText, `${label} version check`);
    return "verified post-sign macOS bytes";
  }
}

function assertPackageContents({
  appOutDir,
  platform = process.platform,
  arch = process.arch,
  phase = "post-sign",
}) {
  if (phase !== "pre-sign" && phase !== "post-sign") {
    throw new Error(`Unknown artifact verification phase: ${phase}`);
  }
  const normalizedArch = targetArch(arch);
  const { specification: nodeSpecification } = targetSpecification("node", platform, normalizedArch);
  const { specification: ffmpegSpecification } = targetSpecification("ffmpeg", platform, normalizedArch);
  if (platform === "win32") {
    const sourcePackage = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    const signExts = sourcePackage.build?.win?.signExts;
    const requiredExclusions = [
      "!node.exe",
      "!ffmpeg.exe",
      ...VC_RUNTIME_DLLS.map((name) => `!${name}`),
    ];
    if (JSON.stringify(signExts) !== JSON.stringify(requiredExclusions)) {
      throw new Error(
        "Windows packaging must preserve exact hash-pinned runtime bytes and official Microsoft VC runtime bytes with " +
        `build.win.signExts set only to ${JSON.stringify(requiredExclusions)}.`
      );
    }
  }
  const resourcesDir = findResourcesDir(path.resolve(appOutDir));
  const appDir = path.join(resourcesDir, "app");
  const distAllowlist = collectPackagedDistAllowlist(appDir);
  const appFiles = walkFiles(appDir);
  const unexpected = appFiles.filter((relative) => !isAllowedAppFile(
    relative,
    platform,
    normalizedArch,
    distAllowlist
  ));
  if (unexpected.length) {
    throw new Error(`Unexpected packaged app files:\n${unexpected.map((file) => `  ${file}`).join("\n")}`);
  }
  assertPackagedSourceGraph(PROJECT_ROOT);
  const packagedFiles = new Set(appFiles);
  const missingSources = collectPackagedSourceGraph(PROJECT_ROOT).files.filter((relative) => !packagedFiles.has(relative));
  if (missingSources.length) {
    throw new Error(`Packaged app is missing files it loads:\n${missingSources.map((file) => `  ${file}`).join("\n")}`);
  }

  const appLicense = path.join(appDir, "LICENSE");
  if (!appFiles.includes("LICENSE")) throw new Error("Packaged app is missing its AGPL LICENSE.");
  const sourceLicense = path.join(PROJECT_ROOT, "LICENSE");
  const sourceLicenseStat = fs.lstatSync(sourceLicense);
  assertPinnedFileSync(appLicense, {
    size: sourceLicenseStat.size,
    sha256: sha256FileSync(sourceLicense),
  }, "Packaged Autochart AGPL license");
  if (!fs.readFileSync(appLicense, "utf8").includes("GNU AFFERO GENERAL PUBLIC LICENSE")) {
    throw new Error("Packaged Autochart LICENSE is not the expected GNU Affero GPL text.");
  }

  for (const component of TAR_BUNDLE_COMPONENTS) {
    assertPackageMetadata(
      path.join(PROJECT_ROOT, component.packagePath),
      component,
      `Bundled tar component ${component.name}`
    );
  }
  assertPackageMetadata(
    path.join(appDir, "node_modules", "tar", "package.json"),
    TAR_BUNDLE_COMPONENTS[0],
    "Packaged tar runtime"
  );
  const blueOakPath = path.join(PROJECT_ROOT, "docs", "blueoak-1.0.0.txt");
  const blueOakText = fs.readFileSync(blueOakPath, "utf8");
  if (!blueOakText.includes("Blue Oak Model License") ||
      !blueOakText.includes("Version 1.0.0") ||
      !blueOakText.includes("https://blueoakcouncil.org/license/1.0.0")) {
    throw new Error("Packaged Blue Oak notice is not the complete version 1.0.0 license text.");
  }
  assertExactCopy(blueOakPath, path.join(appDir, "docs", "blueoak-1.0.0.txt"), "Packaged Blue Oak notice");
  for (const notice of ["gpl-2.0.txt", "lgpl-2.1.txt", "xiph-bsd.txt", "libvpx-bsd.txt", "dav1d-bsd.txt", "svt-av1-clear-bsd.txt", "aom-patent-1.0.txt", "lgpl-3.0.txt", "gpl-3.0.txt", "moonscraper-bsd.txt"]) {
    assertExactCopy(path.join(PROJECT_ROOT, "docs", notice), path.join(appDir, "docs", notice), `Packaged FFmpeg/Xiph notice ${notice}`);
  }

  assertBundledLicenses(appDir);
  for (const helper of ["shared/finalSlots.js", "shared/chartProvenance.js", "shared/timingSignature.js", "engine/lib/chartTiming.mjs"]) {
    assertExactCopy(path.join(PROJECT_ROOT, helper), path.join(appDir, helper), `Packaged helper ${helper}`);
  }

  const nativePrefix = "node_modules/onnxruntime-node/bin/napi-v6/";
  const nativeFiles = appFiles.filter((relative) => relative.startsWith(nativePrefix));
  if (!nativeFiles.length) throw new Error("Packaged app does not contain ONNX Runtime native files.");
  const wrongNativeFiles = nativeFiles.filter(
    (relative) => !relative.startsWith(`${nativePrefix}${platform}/${normalizedArch}/`)
  );
  if (wrongNativeFiles.length) {
    throw new Error(`Packaged app contains ONNX Runtime files for another target:\n${wrongNativeFiles.join("\n")}`);
  }
  const resolvedAppOutDir = path.resolve(appOutDir);
  if (platform === "win32" && normalizedArch === "x64") {
    verifyPackagedVcRuntime(appDir, { platform, arch: normalizedArch });
  }

  for (const forbidden of ["engine/test/", "engine/models-onnx/", "scripts/", "fixtures/", "src/", "public/"]) {
    if (appFiles.some((relative) => relative.startsWith(forbidden))) {
      throw new Error(`Packaged app contains forbidden development content: ${forbidden}`);
    }
  }

  const resourceFiles = walkFiles(resourcesDir);
  const externalFiles = resourceFiles.filter((relative) => !relative.startsWith("app/"));
  const expectedFfmpeg = `ffmpeg/${ffmpegSpecification.executableName}`;
  const nodeRelative = `node-runtime/${nodeSpecification.executableName}`;
  const nodeLicenseRelative = "node-runtime/LICENSE";
  const allowedExternal = externalFiles.filter((relative) =>
    relative === expectedFfmpeg ||
    relative === "ffmpeg/build.json" ||
    relative === nodeRelative ||
    relative === nodeLicenseRelative ||
    (platform === "darwin" && /^[^/]+\.icns$/.test(relative))
  );
  if (allowedExternal.length !== externalFiles.length) {
    const allowed = new Set(allowedExternal);
    throw new Error(`Unexpected packaged resources:\n${externalFiles.filter((file) => !allowed.has(file)).join("\n")}`);
  }

  const ffmpegFiles = resourceFiles.filter((relative) => /(^|\/)ffmpeg(?:\.exe)?$/.test(relative));
  if (ffmpegFiles.length !== 1 || ffmpegFiles[0] !== expectedFfmpeg) {
    throw new Error(`Expected exactly one bundled FFmpeg executable at ${expectedFfmpeg}; found: ${ffmpegFiles.join(", ") || "none"}`);
  }
  const ffmpegExecutable = path.join(resourcesDir, expectedFfmpeg);
  const ffmpegBuild = require("./prepare-ffmpeg.cjs").readBuild({ projectDir: PROJECT_ROOT, platform, arch: normalizedArch });
  assertExactCopy(path.join(ffmpegBuild.directory, "build.json"), path.join(resourcesDir, "ffmpeg/build.json"), "FFmpeg build receipt");
  const ffmpegVerification = assertPinnedExecutable({
    filePath: ffmpegExecutable,
    expected: {
      size: ffmpegBuild.executableSize,
      sha256: ffmpegBuild.executableSha256,
    },
    label: "Bundled FFmpeg executable",
    platform,
    arch: normalizedArch,
    phase,
    versionArgs: ["-version"],
    versionText: ffmpegSpecification.versionText,
  });

  const nodeExecutable = path.join(resourcesDir, nodeRelative);
  const nodeVerification = assertPinnedExecutable({
    filePath: nodeExecutable,
    expected: {
      size: nodeSpecification.executableSize,
      sha256: nodeSpecification.executableSha256,
    },
    label: "Bundled Node executable",
    platform,
    arch: normalizedArch,
    phase,
    versionArgs: ["--version"],
    versionText: `v${NODE_VERSION}`,
  });
  assertPinnedFileSync(path.join(resourcesDir, nodeLicenseRelative), {
    size: nodeSpecification.licenseSize,
    sha256: nodeSpecification.licenseSha256,
  }, "Bundled Node license and third-party notices");

  if (platform === process.platform && normalizedArch === process.arch) {
    assertCommand(nodeExecutable, ["--version"], `v${NODE_VERSION}`, "Bundled Node version check");
    const ortPackage = path.join(appDir, "node_modules", "onnxruntime-node");
    assertCommand(
      nodeExecutable,
      ["-e", `const ort=require(${JSON.stringify(ortPackage)});const names=ort.listSupportedBackends().filter(x=>x.bundled).map(x=>x.name);if(!names.includes('cpu')||!names.includes('webgpu'))process.exit(2);console.log('cpu-webgpu-ok:'+names.join(','))`],
      "cpu-webgpu-ok",
      "Packaged ONNX Runtime backend check"
    );
    const installerModule = path.join(appDir, "electron", "assetInstaller.cjs");
    assertCommand(
      nodeExecutable,
      ["-e", `require(${JSON.stringify(installerModule)});console.log('installer-runtime-ok')`],
      "installer-runtime-ok",
      "Packaged installer dependency check"
    );
    assertCommand(ffmpegExecutable, ["-version"], ffmpegSpecification.versionText, "Bundled FFmpeg check");
    if (platform === "win32" && normalizedArch === "x64") {
      verifyLoadedVcRuntimeDlls(resolvedAppOutDir, { platform, arch: normalizedArch });
    }
  }

  console.log(
    `Artifact allowlist passed: ${appFiles.length} app files, ${nativeFiles.length} target ONNX files, ` +
    `FFmpeg (${ffmpegVerification}), Node v${NODE_VERSION} (${nodeVerification}), and required licenses.`
  );
  return { appFiles: appFiles.length, nativeFiles: nativeFiles.length, resourcesDir };
}

module.exports = (context) => assertPackageContents({
  appOutDir: context.appOutDir,
  platform: context.electronPlatformName,
  arch: context.arch,
  phase: "pre-sign",
});
module.exports.assertPackageContents = assertPackageContents;
module.exports.assertBundledLicenses = assertBundledLicenses;
module.exports.collectPackagedDistAllowlist = collectPackagedDistAllowlist;
module.exports.isAllowedAppFile = isAllowedAppFile;
module.exports.assertPackagedSourceGraph = assertPackagedSourceGraph;
module.exports.collectPackagedSourceGraph = collectPackagedSourceGraph;

if (require.main === module) {
  const appOutDir = process.argv[2] || path.join("release", "linux-unpacked");
  const platform = process.argv[3] || process.platform;
  const arch = process.argv[4] || process.arch;
  const phase = process.argv[5] || "post-sign";
  try {
    assertPackageContents({ appOutDir, platform, arch, phase });
  } catch (error) {
    console.error(error.stack || error.message || error);
    process.exitCode = 1;
  }
}
