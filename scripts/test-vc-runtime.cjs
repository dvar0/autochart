#!/usr/bin/env node
// Windows VC runtime packaging contract: official VS CRT directory checks,
// PE architecture/imports, Microsoft signature/version metadata rules,
// allowlist + copied-byte integrity, no System32/arbitrary DLLs, afterPack
// placement beside the ONNX binding, and packaged allowlist/signExclusions.
"use strict";

const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ALLOWED_DLLS,
  CACHE_RELATIVE,
  MINIMUM_VERSION,
  assertVcRuntimeImports,
  assertX64Pe,
  copyVcRuntimeIntoApp,
  officialVcRuntimeCandidates,
  parsePeInfo,
  prepareVcRuntime,
  validateVcRuntimeFiles,
  validateWindowsDllMetadata,
  verifyCachedVcRuntime,
  verifyPackagedVcRuntime,
  versionAtLeast,
} = require("./vc-runtime.cjs");
const { isAllowedAppFile } = require("./assert-package-contents.cjs");

const ROOT = path.resolve(__dirname, "..");
const REPO_NATIVE = path.join(ROOT, "node_modules", "onnxruntime-node", "bin", "napi-v6", "win32", "x64");

function validMetadata(files, version = [14, 44, 35208, 0]) {
  return files.map((file) => ({
    path: file.path,
    name: file.name,
    status: "Valid",
    subject: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    version,
  }));
}

async function makeOfficialVcDir(root) {
  const directory = path.join(root, "Program Files", "Microsoft Visual Studio", "2022", "BuildTools",
    "VC", "Redist", "MSVC", "14.44.35208", "x64", "Microsoft.VC143.CRT");
  await fsp.mkdir(directory, { recursive: true });
  // Use a real x64 PE file from the Windows ONNX package as each allowlisted
  // DLL fixture; only the PE header/architecture and metadata are under test here.
  for (const name of ALLOWED_DLLS) {
    await fsp.copyFile(path.join(REPO_NATIVE, "onnxruntime_binding.node"), path.join(directory, name));
  }
  // Official directories also carry files outside our allowlist; they must not be copied.
  await fsp.copyFile(path.join(REPO_NATIVE, "onnxruntime_binding.node"), path.join(directory, "msvcp140_2.dll"));
  return directory;
}

async function main() {
  assert.ok(versionAtLeast([14, 44, 0, 0], MINIMUM_VERSION));
  assert.equal(versionAtLeast([14, 43, 99999, 0], MINIMUM_VERSION), false);
  assert.equal(versionAtLeast("14.44.1.0", MINIMUM_VERSION), true);
  assert.equal(versionAtLeast("14.4.1.0", MINIMUM_VERSION), false);
  assert.equal(parsePeInfo(path.join(REPO_NATIVE, "onnxruntime.dll")).machine, 0x8664);

  // Actual PE imports needed by the shipped ONNX Runtime.
  const imports = assertVcRuntimeImports(REPO_NATIVE);
  assert.ok(imports["onnxruntime.dll"].imports.includes("MSVCP140_ATOMIC_WAIT.dll"));
  for (const required of ["msvcp140.dll", "msvcp140_1.dll", "msvcp140_atomic_wait.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
    assert.ok(
      imports["onnxruntime.dll"].imports.some((name) => name.toLowerCase() === required),
      `onnxruntime.dll does not import ${required}`
    );
  }

  // Architecture/import gates reject a non-x64 binary and missing native files.
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "autochart-vc-runtime-")));
  try {
    const nonX64 = path.join(root, "non-x64.bin");
    const peBytes = Buffer.from(await fsp.readFile(path.join(REPO_NATIVE, "onnxruntime_binding.node")));
    const peOffset = peBytes.readUInt32LE(0x3c);
    peBytes.writeUInt16LE(0x14c, peOffset + 4);
    await fsp.writeFile(nonX64, peBytes);
    assert.throws(() => assertX64Pe(nonX64, "fixture"), /must be an x64 PE binary/);
    const emptyNative = path.join(root, "empty-native");
    await fsp.mkdir(emptyNative);
    assert.throws(() => assertVcRuntimeImports(emptyNative), /missing required file/);

    // Microsoft signature and version metadata rules.
    assert.deepEqual(
      validateWindowsDllMetadata({
        name: "msvcp140.dll",
        status: "Valid",
        subject: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
        version: [14, 44, 1, 0],
      }),
      [14, 44, 1, 0]
    );
    assert.throws(() => validateWindowsDllMetadata({
      name: "msvcp140.dll", status: "NotSigned", subject: "", version: [14, 44, 1, 0],
    }), /valid Microsoft Authenticode signature/);
    assert.throws(() => validateWindowsDllMetadata({
      name: "msvcp140.dll", status: "Valid", subject: "CN=Someone Else", version: [14, 44, 1, 0],
    }), /not signed by Microsoft Corporation/);
    assert.throws(() => validateWindowsDllMetadata({
      name: "msvcp140.dll",
      status: "Valid",
      subject: "CN=Microsoft Corporation, O=Microsoft Corporation",
      version: [14, 43, 35208, 0],
    }), /older than/);

    // Official-path enforcement and allowlisted file validation.
    const official = await makeOfficialVcDir(root);
    const validated = validateVcRuntimeFiles(official, { verifyMetadata: (files) => validMetadata(files) });
    assert.deepEqual(validated.files.map((file) => file.name).sort(), [...ALLOWED_DLLS].sort());
    assert.equal(validated.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)), true);
    const arbitrary = path.join(root, "some-other-folder");
    await fsp.mkdir(arbitrary);
    assert.throws(() => validateVcRuntimeFiles(arbitrary), /official Visual Studio redistributable CRT directory|ENOENT/);
    assert.throws(() => validateVcRuntimeFiles(official, {
      verifyMetadata: (files) => files.map((file) => ({ ...validMetadata([file])[0], subject: "CN=Not Microsoft" })),
    }), /not signed by Microsoft Corporation/);
    const symlinkCrt = path.join(root, "linked-crt");
    await fsp.mkdir(path.dirname(symlinkCrt), { recursive: true });
    await fsp.symlink(official, symlinkCrt, "dir");
    assert.throws(() => validateVcRuntimeFiles(symlinkCrt), /real directory|canonical/);

    const candidates = officialVcRuntimeCandidates({
      env: {
        ProgramFiles: path.join(root, "Program Files"),
        "ProgramFiles(x86)": path.join(root, "Program Files (x86)"),
        AUTOCHART_VC_RUNTIME_DIR: "",
      },
    });
    assert.ok(candidates.includes(official), "official VS CRT discovery did not find the fixture CRT directory");
    assert.equal(prepareVcRuntime({ projectDir: root, platform: "linux", arch: "x64" }), null);

    // prepare copies only the allowlisted DLLs by exact hash with a receipt.
    const prepared = prepareVcRuntime({
      projectDir: root,
      platform: "win32",
      arch: "x64",
      env: { ...process.env, AUTOCHART_VC_RUNTIME_DIR: official },
      verifyMetadata: (files) => validMetadata(files),
    });
    const cacheDir = path.join(root, CACHE_RELATIVE);
    assert.equal(prepared.directory, cacheDir);
    assert.deepEqual((await fsp.readdir(cacheDir)).sort(), [...ALLOWED_DLLS, "receipt.json"].sort());
    verifyCachedVcRuntime(root, { platform: "win32", verifyMetadata: (files) => validMetadata(files) });

    // Tampered cache bytes fail integrity verification.
    const cachedFile = path.join(cacheDir, "msvcp140.dll");
    const originalBytes = await fsp.readFile(cachedFile);
    const tampered = Buffer.from(originalBytes);
    tampered[tampered.length - 1] ^= 0xff;
    await fsp.writeFile(cachedFile, tampered);
    assert.throws(() => verifyCachedVcRuntime(root, { platform: "win32", verifyMetadata: (files) => validMetadata(files) }), /checksum mismatch/);
    await fsp.writeFile(cachedFile, originalBytes);

    // afterPack placement beside the ONNX binding; packaged verification sees
    // the exact allowlisted files and rejects any additional VC runtime DLL.
    const appOut = path.join(root, "win-unpacked");
    const appDir = path.join(appOut, "resources", "app");
    const nativeDir = path.join(appDir, "node_modules", "onnxruntime-node", "bin", "napi-v6", "win32", "x64");
    await fsp.mkdir(nativeDir, { recursive: true });
    await fsp.writeFile(path.join(appDir, "package.json"), "{}");
    await fsp.copyFile(path.join(REPO_NATIVE, "onnxruntime.dll"), path.join(nativeDir, "onnxruntime.dll"));
    await fsp.copyFile(path.join(REPO_NATIVE, "onnxruntime_binding.node"), path.join(nativeDir, "onnxruntime_binding.node"));
    const copied = copyVcRuntimeIntoApp(appOut, {
      projectDir: root,
      platform: "win32",
      arch: "x64",
      verifyMetadata: (files) => validMetadata(files),
    });
    assert.equal(copied.nativeDir, nativeDir);
    for (const name of ALLOWED_DLLS) {
      const [packagedBytes, cachedBytes] = await Promise.all([
        fsp.readFile(path.join(nativeDir, name)),
        fsp.readFile(path.join(cacheDir, name)),
      ]);
      assert.equal(packagedBytes.equals(cachedBytes), true, `${name} was not copied byte-for-byte next to the ONNX binding`);
    }
    const packaged = verifyPackagedVcRuntime(appDir, {
      platform: "win32",
      arch: "x64",
      verifyMetadata: (files) => validMetadata(files),
    });
    assert.deepEqual(packaged.files.sort(), [...ALLOWED_DLLS].sort());
    await fsp.copyFile(path.join(REPO_NATIVE, "onnxruntime_binding.node"), path.join(nativeDir, "msvcp140_2.dll"));
    assert.throws(() => verifyPackagedVcRuntime(appDir, {
      platform: "win32",
      arch: "x64",
      verifyMetadata: (files) => validMetadata(files),
    }), /unallowlisted VC runtime DLLs/);
    await fsp.rm(path.join(nativeDir, "msvcp140_2.dll"));
    assert.equal(verifyPackagedVcRuntime(appDir, {
      platform: "linux", arch: "x64", verifyMetadata: (files) => validMetadata(files),
    }), null);

    // Packaged allowlist + signExclusions.
    for (const name of ALLOWED_DLLS) {
      const relative = `node_modules/onnxruntime-node/bin/napi-v6/win32/x64/${name}`;
      assert.equal(isAllowedAppFile(relative, "win32", "x64"), true);
      assert.equal(isAllowedAppFile(relative, "linux", "x64"), false);
      assert.equal(isAllowedAppFile(relative, "win32", "arm64"), false);
    }
    assert.equal(isAllowedAppFile("node_modules/onnxruntime-node/bin/napi-v6/win32/x64/msvcp140_2.dll", "win32", "x64"), false);
    assert.equal(isAllowedAppFile("node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll", "win32", "x64"), true);
    assert.equal(isAllowedAppFile("electron/msvcp140.dll", "win32", "x64"), false);
    const sourcePackage = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    assert.deepEqual(sourcePackage.build.win.signExts, [
      "!node.exe",
      "!ffmpeg.exe",
      ...ALLOWED_DLLS.map((name) => `!${name}`),
    ]);
    assert.equal(sourcePackage.build.afterPack, "scripts/after-pack.cjs");

    console.log("VC runtime packaging: official VS CRT discovery, Microsoft signature/version >=14.44, x64 PE imports, allowlist/integrity, app-local placement and packaged gates passed");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
