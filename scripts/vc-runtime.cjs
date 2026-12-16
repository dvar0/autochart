"use strict";

// App-local Microsoft Visual C++ runtime for Windows packages. The official
// Visual Studio CRT redistributable directory on the Windows builder is
// located, every allowlisted DLL is checked for x64 PE architecture and
// Microsoft Authenticode signature/version >= 14.44, copied to the build cache
// by exact hash, and only then placed beside onnxruntime's native binding.
// No DLLs live in the source tree, none are taken from System32, and none are
// re-signed.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const manifest = require("./runtime-artifacts.json");

const CONFIG = manifest.vcRuntime;
const ALLOWED_DLLS = Object.freeze([...CONFIG.dlls]);
const ALLOWED_SET = new Set(ALLOWED_DLLS.map((name) => name.toLowerCase()));
const REQUIRED_IMPORTS = CONFIG.requiredImports;
const MINIMUM_VERSION = CONFIG.minimumVersion.split(".").map(Number);
const OFFICIAL_CRT_PATH = /(?:^|[\\/])VC[\\/]Redist[\\/]MSVC[\\/][^\\/]+[\\/]x64[\\/]Microsoft\.VC14\d*\.CRT[\\/]?$/i;
const VC_LIBRARY_IMPORT = /^(?:msvcp140|vcruntime140|concrt140|vccorlib140)/i;
const NATIVE_BINDING_RELATIVE = path.join(
  "node_modules", "onnxruntime-node", "bin", "napi-v6", "win32", "x64"
);
const CACHE_RELATIVE = path.join("node_modules", ".cache", "autochart-vc-runtime", "win32-x64");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function readCString(buffer, offset, end) {
  let stop = offset;
  while (stop < end && buffer[stop] !== 0) stop += 1;
  return buffer.toString("ascii", offset, stop);
}

// Minimal PE32/PE32+ import table reader: enough to verify the architecture
// and every DLL name the shipped ONNX runtime actually imports.
function parsePeInfo(filePath) {
  const buffer = fs.readFileSync(filePath);
  if (buffer.length < 64 || buffer.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`Not a PE executable: ${filePath}`);
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset + 24 > buffer.length || buffer.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") {
    throw new Error(`Missing PE header: ${filePath}`);
  }
  const machine = buffer.readUInt16LE(peOffset + 4);
  const sectionCount = buffer.readUInt16LE(peOffset + 6);
  const optionalSize = buffer.readUInt16LE(peOffset + 20);
  const optional = peOffset + 24;
  if (optional + optionalSize > buffer.length) throw new Error(`Truncated optional PE header: ${filePath}`);
  const magic = buffer.readUInt16LE(optional);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error(`Unknown PE optional header: ${filePath}`);
  const is64 = magic === 0x20b;
  const dataDirectory = optional + (is64 ? 112 : 96);
  const importRva = optionalSize >= (is64 ? 120 : 104) ? buffer.readUInt32LE(dataDirectory + 8) : 0;
  const sections = [];
  const sectionStart = optional + optionalSize;
  for (let i = 0; i < sectionCount; i += 1) {
    const entry = sectionStart + i * 40;
    if (entry + 40 > buffer.length) throw new Error(`Truncated PE section table: ${filePath}`);
    const virtualSize = buffer.readUInt32LE(entry + 8);
    const virtualAddress = buffer.readUInt32LE(entry + 12);
    const rawSize = buffer.readUInt32LE(entry + 16);
    const rawPointer = buffer.readUInt32LE(entry + 20);
    sections.push({
      virtualAddress,
      virtualSize: Math.max(virtualSize, rawSize),
      rawSize,
      rawPointer,
    });
  }
  const rvaToOffset = (rva) => {
    for (const section of sections) {
      if (rva >= section.virtualAddress && rva < section.virtualAddress + section.virtualSize) {
        const delta = rva - section.virtualAddress;
        if (delta >= section.rawSize) throw new Error(`RVA outside PE file data: ${filePath}`);
        return section.rawPointer + delta;
      }
    }
    throw new Error(`Unmapped PE RVA: ${filePath}`);
  };
  const imports = [];
  if (importRva) {
    let descriptor = rvaToOffset(importRva);
    const seen = new Set();
    for (;;) {
      if (descriptor + 20 > buffer.length) throw new Error(`Truncated PE import table: ${filePath}`);
      const nameRva = buffer.readUInt32LE(descriptor + 12);
      if (!nameRva) break;
      if (seen.has(descriptor)) break;
      seen.add(descriptor);
      const nameOffset = rvaToOffset(nameRva);
      imports.push(readCString(buffer, nameOffset, buffer.length));
      descriptor += 20;
      if (imports.length > 4096) throw new Error(`Unreasonable PE import count: ${filePath}`);
    }
  }
  return {
    path: filePath,
    machine,
    is64,
    imports,
  };
}

function assertX64Pe(filePath, label = filePath) {
  const info = parsePeInfo(filePath);
  if (info.machine !== 0x8664 || !info.is64) {
    throw new Error(`${label} must be an x64 PE binary (machine 0x${info.machine.toString(16)}).`);
  }
  return info;
}

function assertVcRuntimeImports(nativeDir, options = {}) {
  const required = options.requiredImports || REQUIRED_IMPORTS;
  const allowed = new Set((options.allowedDlls || ALLOWED_DLLS).map((name) => name.toLowerCase()));
  const results = {};
  const entries = fs.readdirSync(nativeDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:dll|node)$/i.test(entry.name)) continue;
    const filePath = path.join(nativeDir, entry.name);
    const info = assertX64Pe(filePath, `Packaged native runtime ${entry.name}`);
    const vcImports = info.imports
      .map((name) => path.win32.basename(name))
      .filter((name) => VC_LIBRARY_IMPORT.test(name));
    for (const name of vcImports) {
      if (!allowed.has(name.toLowerCase())) {
        throw new Error(`Packaged native runtime ${entry.name} imports an unallowlisted VC runtime DLL: ${name}`);
      }
    }
    const expected = required[entry.name];
    if (expected) {
      const present = new Set(vcImports.map((name) => name.toLowerCase()));
      const missing = expected.filter((name) => !present.has(name.toLowerCase()));
      if (missing.length) {
        throw new Error(`Packaged native runtime ${entry.name} does not import required VC runtime DLL(s): ${missing.join(", ")}`);
      }
    }
    results[entry.name] = { machine: info.machine, imports: info.imports };
  }
  for (const name of Object.keys(required)) {
    if (!results[name]) throw new Error(`Packaged native runtime is missing required file: ${name}`);
  }
  return results;
}

function parseVersion(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === "string" && value.trim()) {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(value.trim());
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] || 0)];
  }
  return null;
}

function versionAtLeast(version, minimum = MINIMUM_VERSION) {
  const value = parseVersion(version);
  if (!value) return false;
  const length = Math.max(value.length, minimum.length);
  for (let i = 0; i < length; i += 1) {
    const left = value[i] || 0;
    const right = minimum[i] || 0;
    if (left !== right) return left > right;
  }
  return true;
}

function validateWindowsDllMetadata(metadata, { minimumVersion = MINIMUM_VERSION } = {}) {
  if (!metadata || typeof metadata !== "object") throw new Error("Missing Windows DLL signature metadata.");
  if (String(metadata.status || "") !== "Valid") {
    throw new Error(`${metadata.name || metadata.path || "DLL"} does not have a valid Microsoft Authenticode signature (${metadata.status || "unknown"}).`);
  }
  const subject = String(metadata.subject || "");
  if (!/(?:^|,\s*)(?:CN|O)=Microsoft Corporation(?:,|$)/i.test(subject)) {
    throw new Error(`${metadata.name || metadata.path || "DLL"} is not signed by Microsoft Corporation: ${subject || "no signer"}.`);
  }
  const version = parseVersion(metadata.version);
  if (!version || !versionAtLeast(version, minimumVersion)) {
    throw new Error(
      `${metadata.name || metadata.path || "DLL"} version ${Array.isArray(metadata.version) ? metadata.version.join(".") : metadata.version || "unknown"} ` +
      `is older than ${minimumVersion.join(".")}.`
    );
  }
  return version;
}

function queryWindowsDllMetadata(files) {
  if (process.platform !== "win32") {
    throw new Error("Windows VC runtime signature and version checks require Windows.");
  }
  const payload = Buffer.from(JSON.stringify(files), "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$items = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    "$result = foreach ($file in @($items)) {",
    "  $sig = Get-AuthenticodeSignature -LiteralPath $file",
    "  $vi = [Diagnostics.FileVersionInfo]::GetVersionInfo($file)",
    "  [pscustomobject]@{",
    "    path = [string]$file",
    "    name = [IO.Path]::GetFileName([string]$file)",
    "    status = [string]$sig.Status",
    "    subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }",
    "    version = @([int]$vi.FileMajorPart, [int]$vi.FileMinorPart, [int]$vi.FileBuildPart, [int]$vi.FilePrivatePart)",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @($result) -Compress",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (run.error) throw new Error(`Windows DLL signature check failed: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`Windows DLL signature check failed (${run.status}): ${(run.stderr || "").trim()}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(run.stdout.trim());
  } catch {
    throw new Error("Windows DLL signature check returned unreadable output.");
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const byPath = new Map(list.map((item) => [path.resolve(String(item.path || "")).toLowerCase(), item]));
  return files.map((file) => {
    const item = byPath.get(path.resolve(file).toLowerCase());
    if (!item) throw new Error(`Windows DLL signature check did not report ${path.basename(file)}.`);
    return item;
  });
}

function validateVcRuntimeFiles(directory, {
  requireOfficialPath = true,
  verifyMetadata = null,
  platform = process.platform,
} = {}) {
  const resolved = path.resolve(String(directory || ""));
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`VC runtime directory must be a real directory: ${resolved}`);
  }
  if (requireOfficialPath && !OFFICIAL_CRT_PATH.test(resolved)) {
    throw new Error(`VC runtime must come from the official Visual Studio redistributable CRT directory: ${resolved}`);
  }
  const canonical = fs.realpathSync(resolved);
  if (process.platform === "win32" ? canonical.toLowerCase() !== resolved.toLowerCase() : canonical !== resolved) {
    throw new Error(`VC runtime directory must be canonical: ${resolved}`);
  }
  const sourceFiles = ALLOWED_DLLS.map((name) => {
    const filePath = path.join(resolved, name);
    const fileStat = fs.lstatSync(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error(`VC runtime entry must be a regular non-symlink file: ${filePath}`);
    }
    assertX64Pe(filePath, `Microsoft VC runtime ${name}`);
    return {
      name,
      path: filePath,
      size: fileStat.size,
      sha256: sha256File(filePath),
    };
  });
  const metadata = verifyMetadata ? verifyMetadata(sourceFiles) : (platform === "win32" ? queryWindowsDllMetadata(sourceFiles.map((file) => file.path)) : null);
  if (!metadata) {
    throw new Error("Windows VC runtime Authenticode signature and version verification is required.");
  }
  const byPath = new Map(metadata.map((item) => [
    path.resolve(String(item.path || item.name || "")).toLowerCase(),
    item,
  ]));
  const files = sourceFiles.map((file) => {
    const item = byPath.get(path.resolve(file.path).toLowerCase()) || byPath.get(file.name.toLowerCase());
    const version = validateWindowsDllMetadata({ name: file.name, ...(item || {}) });
    return { ...file, version, signer: item?.subject || "" };
  });
  return { target: "win32-x64", minimumVersion: MINIMUM_VERSION, files };
}

function versionFromDirectoryName(directory) {
  const parts = path.resolve(directory).split(/[\\/]/);
  const x64Index = parts.lastIndexOf("x64");
  return parseVersion(parts[x64Index - 1]) || [0, 0, 0, 0];
}

function compareVersionsDescending(left, right) {
  const a = versionFromDirectoryName(left);
  const b = versionFromDirectoryName(right);
  for (let i = 0; i < 4; i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (b[i] || 0) - (a[i] || 0);
  }
  return left.localeCompare(right);
}

function officialVcRuntimeCandidates({ env = process.env } = {}) {
  const explicit = String(env.AUTOCHART_VC_RUNTIME_DIR || "").trim();
  if (explicit) return [path.resolve(explicit)];
  const roots = new Set();
  const installers = [];
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  for (const base of [pf, pf86]) {
    roots.add(path.join(base, "Microsoft Visual Studio", "2022", "Enterprise"));
    roots.add(path.join(base, "Microsoft Visual Studio", "2022", "Professional"));
    roots.add(path.join(base, "Microsoft Visual Studio", "2022", "Community"));
    roots.add(path.join(base, "Microsoft Visual Studio", "2022", "BuildTools"));
    installers.push(path.join(base, "Microsoft Visual Studio", "Installer", "vswhere.exe"));
  }
  for (const vswhere of installers) {
    if (!fs.existsSync(vswhere)) continue;
    const result = spawnSync(vswhere, ["-all", "-products", "*", "-property", "installationPath"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    if (result.status !== 0) continue;
    for (const line of String(result.stdout || "").split(/\r?\n/)) {
      const value = line.trim();
      if (value) roots.add(value);
    }
  }
  const candidates = [];
  for (const root of roots) {
    const msvc = path.join(root, "VC", "Redist", "MSVC");
    let entries;
    try {
      entries = fs.readdirSync(msvc, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const x64 = path.join(msvc, entry.name, "x64");
      let crtDirs;
      try {
        crtDirs = fs.readdirSync(x64, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const crt of crtDirs) {
        if (!crt.isDirectory() || !/^Microsoft\.VC14\d*\.CRT$/i.test(crt.name)) continue;
        candidates.push(path.join(x64, crt.name));
      }
    }
  }
  return [...new Set(candidates)].sort(compareVersionsDescending);
}

function prepareVcRuntime({ projectDir = path.resolve(__dirname, ".."), platform = process.platform, arch = process.arch, env = process.env, verifyMetadata = null } = {}) {
  if (platform !== "win32" || arch !== "x64") return null;
  const candidates = officialVcRuntimeCandidates({ env });
  if (!candidates.length) {
    throw new Error(
      `Windows VC runtime ${CONFIG.minimumVersion}+ was not found. Install the Visual Studio C++ build tools ` +
      "redistributable files (VC\\Redist\\MSVC\\<version>\\x64\\Microsoft.VC143.CRT) or point AUTOCHART_VC_RUNTIME_DIR at it."
    );
  }
  let validated = null;
  const failures = [];
  for (const candidate of candidates) {
    try {
      validated = validateVcRuntimeFiles(candidate, { verifyMetadata, platform });
      break;
    } catch (error) {
      failures.push(`${candidate}: ${error.message}`);
    }
  }
  if (!validated) {
    throw new Error(`No official Visual Studio VC runtime directory passed verification:\n${failures.join("\n")}`);
  }
  const cacheRoot = path.join(projectDir, "node_modules", ".cache", "autochart-vc-runtime");
  const cacheDir = path.join(projectDir, CACHE_RELATIVE);
  fs.mkdirSync(cacheRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(cacheRoot, "prepare-"));
  try {
    for (const file of validated.files) {
      const target = path.join(staging, file.name);
      fs.copyFileSync(file.path, target);
      if (sha256File(target) !== file.sha256 || fs.lstatSync(target).size !== file.size) {
        throw new Error(`VC runtime copy hash mismatch: ${file.name}`);
      }
    }
    const receipt = {
      target: "win32-x64",
      minimumVersion: CONFIG.minimumVersion,
      files: validated.files.map((file) => ({
        name: file.name,
        size: file.size,
        sha256: file.sha256,
        version: file.version,
      })),
    };
    fs.writeFileSync(path.join(staging, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.renameSync(staging, cacheDir);
    return { directory: cacheDir, receiptPath: path.join(cacheDir, "receipt.json"), receipt };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function verifyCachedVcRuntime(projectDir, { verifyMetadata = null, platform = process.platform } = {}) {
  const cacheDir = path.join(projectDir, CACHE_RELATIVE);
  const receiptPath = path.join(cacheDir, "receipt.json");
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(`Prepared Windows VC runtime is missing (${receiptPath}): ${error.message}`);
  }
  if (!receipt || receipt.target !== "win32-x64" || !Array.isArray(receipt.files)) {
    throw new Error("Prepared Windows VC runtime receipt is invalid.");
  }
  const names = receipt.files.map((file) => file.name).sort();
  if (JSON.stringify(names) !== JSON.stringify([...ALLOWED_DLLS].sort())) {
    throw new Error("Prepared Windows VC runtime receipt does not match the allowlist.");
  }
  const files = receipt.files.map((file) => {
    const filePath = path.join(cacheDir, file.name);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== file.size) {
      throw new Error(`Prepared Windows VC runtime file changed: ${file.name}`);
    }
    if (sha256File(filePath) !== file.sha256) {
      throw new Error(`Prepared Windows VC runtime checksum mismatch: ${file.name}`);
    }
    assertX64Pe(filePath, `Prepared Microsoft VC runtime ${file.name}`);
    return { name: file.name, path: filePath, size: file.size, sha256: file.sha256, version: file.version };
  });
  const metadata = verifyMetadata ? verifyMetadata(files) : (platform === "win32" ? queryWindowsDllMetadata(files.map((file) => file.path)) : null);
  if (metadata) {
    const byPath = new Map(metadata.map((item) => [path.resolve(String(item.path || item.name || "")).toLowerCase(), item]));
    for (const file of files) {
      const item = byPath.get(path.resolve(file.path).toLowerCase()) || byPath.get(file.name.toLowerCase());
      validateWindowsDllMetadata({ name: file.name, ...(item || {}) });
    }
  }
  return { directory: cacheDir, receiptPath, receipt, files };
}

function findWindowsResourcesDir(appOutDir) {
  const resources = path.join(appOutDir, "resources");
  if (fs.existsSync(path.join(resources, "app", "package.json"))) return resources;
  throw new Error(`Could not locate Windows app resources under ${appOutDir}`);
}

function copyVcRuntimeIntoApp(appOutDir, { projectDir = path.resolve(__dirname, ".."), platform = process.platform, arch = process.arch, verifyMetadata = null } = {}) {
  if (platform !== "win32" || arch !== "x64") return null;
  const prepared = verifyCachedVcRuntime(projectDir, { verifyMetadata, platform });
  const resourcesDir = findWindowsResourcesDir(appOutDir);
  const nativeDir = path.join(resourcesDir, "app", NATIVE_BINDING_RELATIVE);
  const nativeStat = fs.lstatSync(nativeDir);
  if (nativeStat.isSymbolicLink() || !nativeStat.isDirectory()) {
    throw new Error(`Packaged ONNX Runtime directory must be a real directory: ${nativeDir}`);
  }
  for (const file of prepared.files) {
    const target = path.join(nativeDir, file.name);
    if (fs.existsSync(target)) {
      const existing = fs.lstatSync(target);
      if (existing.isSymbolicLink() || !existing.isFile() || sha256File(target) !== file.sha256) {
        throw new Error(`Packaged ONNX Runtime directory already has a different ${file.name}.`);
      }
      continue;
    }
    fs.copyFileSync(file.path, target);
    const copied = fs.lstatSync(target);
    if (copied.isSymbolicLink() || !copied.isFile() || copied.size !== file.size || sha256File(target) !== file.sha256) {
      throw new Error(`Windows VC runtime copy failed its integrity check: ${file.name}`);
    }
  }
  assertVcRuntimeImports(nativeDir, { requiredImports: REQUIRED_IMPORTS, allowedDlls: ALLOWED_DLLS });
  return { nativeDir, files: prepared.files.map((file) => file.name) };
}

function verifyPackagedVcRuntime(appDir, { platform = process.platform, arch = process.arch, verifyMetadata = null } = {}) {
  if (platform !== "win32" || arch !== "x64") return null;
  const nativeDir = path.join(appDir, NATIVE_BINDING_RELATIVE);
  const nativeStat = fs.lstatSync(nativeDir);
  if (nativeStat.isSymbolicLink() || !nativeStat.isDirectory()) {
    throw new Error(`Packaged ONNX Runtime directory must be a real directory: ${nativeDir}`);
  }
  const entries = fs.readdirSync(nativeDir, { withFileTypes: true });
  const unexpected = entries
    .filter((entry) => /^(?:msvcp140|vcruntime140|concrt140|vccorlib140)/i.test(entry.name) && !ALLOWED_SET.has(entry.name.toLowerCase()))
    .map((entry) => entry.name);
  if (unexpected.length) {
    throw new Error(`Packaged app contains unallowlisted VC runtime DLLs: ${unexpected.join(", ")}`);
  }
  const files = ALLOWED_DLLS.map((name) => {
    const filePath = path.join(nativeDir, name);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Packaged VC runtime DLL must be a regular file: ${name}`);
    }
    assertX64Pe(filePath, `Packaged Microsoft VC runtime ${name}`);
    return { name, path: filePath, size: stat.size, sha256: sha256File(filePath) };
  });
  assertVcRuntimeImports(nativeDir, { requiredImports: REQUIRED_IMPORTS, allowedDlls: ALLOWED_DLLS });
  const metadata = verifyMetadata ? verifyMetadata(files) : (platform === "win32" ? queryWindowsDllMetadata(files.map((file) => file.path)) : null);
  if (!metadata) {
    throw new Error("Packaged Windows VC runtime Authenticode/version verification requires Windows.");
  }
  const byPath = new Map(metadata.map((item) => [path.resolve(String(item.path || item.name || "")).toLowerCase(), item]));
  for (const file of files) {
    const item = byPath.get(path.resolve(file.path).toLowerCase()) || byPath.get(file.name.toLowerCase());
    validateWindowsDllMetadata({ name: file.name, ...(item || {}) });
  }
  return { nativeDir, files: files.map((file) => file.name) };
}

function probeLoadedModules(command, args, env, label) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-vc-probe-"));
  const script = path.join(tempDir, "probe.cjs");
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    fs.writeFileSync(script, `
const { spawnSync } = require("child_process");
const ortPath = process.argv[2];
const ort = require(ortPath);
const result = { backends: ort.listSupportedBackends().filter((b) => b.bundled).map((b) => b.name), modules: [] };
const ps = spawnSync(${JSON.stringify(powershell)}, ["-NoProfile", "-NonInteractive", "-Command",
  "$p = Get-Process -Id " + process.pid + "; $p.Modules | ForEach-Object { $_.FileName }"], { encoding: "utf8", windowsHide: true });
if (ps.status === 0) result.modules = String(ps.stdout || "").split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
else result.moduleError = String(ps.stderr || ps.error || "powershell failed");
console.log(JSON.stringify(result));
`);
    const run = spawnSync(command, [script, args.ortPackage], {
      encoding: "utf8",
      env,
      cwd: tempDir,
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error) throw new Error(`${label} probe failed to start: ${run.error.message}`);
    if (run.status !== 0) {
      throw new Error(`${label} probe exited ${run.status}: ${(run.stderr || run.stdout || "").trim().slice(-2000)}`);
    }
    const lines = String(run.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    let parsed;
    try {
      parsed = JSON.parse(lines[lines.length - 1]);
    } catch {
      throw new Error(`${label} probe returned unreadable output: ${String(run.stdout || "").slice(-2000)}`);
    }
    return parsed;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function verifyLoadedVcRuntimeDlls(appOutDir, { platform = process.platform, arch = process.arch } = {}) {
  if (platform !== "win32" || arch !== "x64" || process.platform !== "win32") return null;
  const resourcesDir = findWindowsResourcesDir(appOutDir);
  const appDir = path.join(resourcesDir, "app");
  const nativeDir = path.join(appDir, NATIVE_BINDING_RELATIVE);
  const ortPackage = path.join(appDir, "node_modules", "onnxruntime-node");
  const nodeExe = path.join(resourcesDir, "node-runtime", "node.exe");
  const electronExe = path.join(path.dirname(resourcesDir), "Autochart.exe");
  for (const [label, executable] of [["Bundled Node", nodeExe], ["Electron-as-node", electronExe]]) {
    if (!fs.existsSync(executable)) throw new Error(`${label} executable is missing: ${executable}`);
  }
  const expected = new Map(ALLOWED_DLLS.map((name) => [name.toLowerCase(), path.resolve(nativeDir, name).toLowerCase()]));
  const checks = [
    {
      label: "Bundled Node",
      command: nodeExe,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "" },
    },
    {
      label: "Electron-as-node",
      command: electronExe,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  ];
  const report = {};
  for (const check of checks) {
    const env = { ...check.env };
    if (!env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
    const result = probeLoadedModules(check.command, { ortPackage }, env, check.label);
    if (!result.backends?.includes("cpu") || !result.backends?.includes("webgpu")) {
      throw new Error(`${check.label} loaded ONNX Runtime without cpu/webgpu: ${JSON.stringify(result.backends)}`);
    }
    if (result.moduleError) throw new Error(`${check.label} module inventory failed: ${result.moduleError}`);
    const loaded = new Map();
    for (const modulePath of result.modules || []) {
      const base = path.win32.basename(modulePath).toLowerCase();
      if (!expected.has(base)) continue;
      loaded.set(base, path.resolve(modulePath).toLowerCase());
    }
    const wrong = [];
    for (const [name, wantedPath] of expected) {
      const actual = loaded.get(name);
      if (!actual) wrong.push(`${name} was not loaded`);
      else if (actual !== wantedPath) wrong.push(`${name} loaded from ${actual} instead of ${wantedPath}`);
    }
    if (wrong.length) throw new Error(`${check.label} did not load app-local VC runtime DLLs: ${wrong.join("; ")}`);
    report[check.label] = Object.fromEntries(loaded);
  }
  return report;
}

module.exports = {
  ALLOWED_DLLS,
  CACHE_RELATIVE,
  CONFIG,
  MINIMUM_VERSION,
  NATIVE_BINDING_RELATIVE,
  REQUIRED_IMPORTS,
  assertVcRuntimeImports,
  assertX64Pe,
  copyVcRuntimeIntoApp,
  officialVcRuntimeCandidates,
  parsePeInfo,
  parseVersion,
  prepareVcRuntime,
  queryWindowsDllMetadata,
  sha256File,
  validateVcRuntimeFiles,
  validateWindowsDllMetadata,
  verifyCachedVcRuntime,
  verifyLoadedVcRuntimeDlls,
  verifyPackagedVcRuntime,
  versionAtLeast,
};
