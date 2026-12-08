"use strict";

const assert = require("assert/strict");
const crypto = require("crypto");
const fs = require("fs/promises");
const http = require("http");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const {
  DEFAULT_LIMITS,
  extractArchiveToTarget,
  inspectArchive,
} = require("../electron/archiveSafety.cjs");
const installer = require("../electron/assetInstaller.cjs").__test;

let assertions = 0;
function pass() {
  assertions += 1;
}

async function rejects(action, pattern) {
  await assert.rejects(typeof action === "function" ? action : () => action, pattern);
  pass();
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function pinnedCatalog(files, options = {}) {
  const licenseFiles = options.licenseFiles || files
    .filter((file) => file?.source === installer.FILE_SOURCE_BUNDLED_LICENSE)
    .map((file) => file.path);
  return {
    schemaVersion: installer.PINNED_CATALOG_SCHEMA_VERSION,
    defaults: { packId: "test-pack" },
    components: [{
      id: "test-component",
      kind: "chart-model",
      label: "Test component",
      license: "CC-BY-NC-SA-4.0",
      attribution: {
        title: "Test model",
        creator: "Test creator",
        source: "Test fixture",
        license: "CC-BY-NC-SA-4.0",
      },
      licenseFiles,
      files,
    }],
    packs: [{ id: "test-pack", label: "Test pack", components: ["test-component"] }],
  };
}

function zipCrc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data || "");
    const crc = zipCrc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    const mode = entry.mode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuffer = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, end]);
}

function writeTarString(header, offset, length, value) {
  Buffer.from(String(value), "utf8").copy(header, offset, 0, length);
}

function tarOctal(value, length) {
  return `${Number(value).toString(8).padStart(length - 1, "0")}\0`;
}

function makeTar(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data || "");
    const header = Buffer.alloc(512);
    writeTarString(header, 0, 100, entry.name);
    writeTarString(header, 100, 8, tarOctal(entry.mode ?? 0o644, 8));
    writeTarString(header, 108, 8, tarOctal(0, 8));
    writeTarString(header, 116, 8, tarOctal(0, 8));
    writeTarString(header, 124, 12, tarOctal(entry.type === "5" ? 0 : data.length, 12));
    writeTarString(header, 136, 12, tarOctal(0, 12));
    header.fill(0x20, 148, 156);
    writeTarString(header, 156, 1, entry.type || "0");
    writeTarString(header, 157, 100, entry.link || "");
    writeTarString(header, 257, 6, "ustar\0");
    writeTarString(header, 263, 2, "00");
    const checksum = [...header].reduce((sum, byte) => sum + byte, 0);
    writeTarString(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
    parts.push(header);
    if (entry.type !== "5") {
      parts.push(data);
      const remainder = data.length % 512;
      if (remainder) parts.push(Buffer.alloc(512 - remainder));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

async function writeFixture(root, name, data) {
  const filePath = path.join(root, name);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, data);
  return filePath;
}

function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

async function testCatalogPaths(root) {
  const body = Buffer.from("license fixture\n");
  const validFile = {
    path: "licenses/notice.txt",
    source: installer.FILE_SOURCE_BUNDLED_LICENSE,
    size: body.length,
    sha256: sha256(body),
  };
  installer.validatePinnedCatalog(pinnedCatalog([validFile]), root);
  pass();

  for (const malicious of [
    "/absolute.bin",
    "C:/drive.bin",
    "C:drive-relative.bin",
    "//server/share.bin",
    "../escape.bin",
    "models/../escape.bin",
    "./dot.bin",
    "models//double.bin",
    "models\\backslash.bin",
    "models\u2215unicode.bin",
    "models/:stream.bin",
  ]) {
    const file = { ...validFile, path: malicious };
    assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([file]), root));
    pass();
  }

  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([{ path: "licenses/notice.txt", sha256: validFile.sha256 }]), root));
  pass();
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([{ path: "licenses/notice.txt", size: body.length }]), root));
  pass();
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([validFile, { ...validFile }]), root));
  pass();
  const conflicting = { path: "licenses/notice.txt/child", size: 1, sha256: sha256(Buffer.from("x")) };
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([validFile, conflicting]), root));
  pass();

  assert.throws(() => installer.validatePinnedCatalog({ ...pinnedCatalog([validFile]), schemaVersion: 1 }, root), /schemaVersion/i);
  pass();
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([{ ...validFile, source: undefined }]), root), /source/i);
  pass();
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([{ ...validFile, source: "filesystem" }]), root), /source/i);
  pass();
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([{ ...validFile, path: "notice.txt" }]), root), /licenses/i);
  pass();
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([
    { ...validFile, source: installer.FILE_SOURCE_REMOTE },
  ], { licenseFiles: [validFile.path] }), root), /not sourced from the app bundle/i);
  pass();
  const remoteModel = {
    path: "models/model.bin",
    source: installer.FILE_SOURCE_REMOTE,
    size: 1,
    sha256: sha256(Buffer.from("m")),
  };
  assert.throws(() => installer.validatePinnedCatalog(pinnedCatalog([
    validFile,
    { ...remoteModel, source: installer.FILE_SOURCE_BUNDLED_LICENSE, path: "licenses/undeclared.txt" },
  ], { licenseFiles: [validFile.path] }), root), /not declared/i);
  pass();
}

async function testArchives(root) {
  const archiveRoot = path.join(root, "archives");
  await fs.mkdir(archiveRoot, { recursive: true });
  const maliciousZipCases = [
    ["zip-traversal.zip", [{ name: "../escape.txt", data: "x" }], /traversal|relative/i],
    ["zip-absolute.zip", [{ name: "/absolute.txt", data: "x" }], /absolute|relative/i],
    ["zip-duplicate.zip", [{ name: "same.txt", data: "x" }, { name: "same.txt", data: "y" }], /duplicate/i],
    ["zip-conflict.zip", [{ name: "node", data: "x" }, { name: "node/child", data: "y" }], /conflict/i],
    ["zip-ambiguous.zip", [{ name: "file:stream", data: "x" }], /ambiguous/i],
    ["zip-symlink.zip", [{ name: "link", data: "target", mode: 0o120777 }], /link|special/i],
  ];
  for (const [name, entries, pattern] of maliciousZipCases) {
    const archive = await writeFixture(archiveRoot, name, makeZip(entries));
    await rejects(inspectArchive(archive), pattern);
  }
  const largeZip = await writeFixture(archiveRoot, "zip-large.zip", makeZip([{ name: "large.bin", data: "xx" }]));
  await rejects(inspectArchive(largeZip, { maxEntryBytes: 1 }), /size limit/i);
  const manyZip = await writeFixture(archiveRoot, "zip-many.zip", makeZip([{ name: "a", data: "a" }, { name: "b", data: "b" }]));
  await rejects(inspectArchive(manyZip, { maxEntries: 1 }), /more than 1/i);

  const validZip = await writeFixture(archiveRoot, "valid.zip", makeZip([
    { name: "pack/", type: "directory" },
    { name: "pack/model.bin", data: "valid zip" },
  ]));
  const zipTarget = path.join(root, "zip-target");
  await fs.mkdir(zipTarget);
  await fs.mkdir(path.join(zipTarget, "pack"));
  await fs.writeFile(path.join(zipTarget, "pack", "model.bin"), "old");
  await extractArchiveToTarget(validZip, zipTarget);
  assert.equal(await fs.readFile(path.join(zipTarget, "pack", "model.bin"), "utf8"), "valid zip");
  const cleanupStagingTarget = path.join(root, "archive-cleanup-target");
  const cleanupStagingHeldRoot = path.join(root, "archive-cleanup-held");
  const cleanupStagingOutside = path.join(root, "archive-cleanup-outside");
  const cleanupStaging = path.join(cleanupStagingTarget, ".stage");
  await fs.mkdir(cleanupStagingTarget);
  await fs.mkdir(cleanupStagingOutside);
  await fs.writeFile(path.join(cleanupStagingOutside, "sentinel"), "outside staging sentinel");
  await rejects(
    extractArchiveToTarget(validZip, cleanupStagingTarget, {
      stagingRoot: cleanupStaging,
      beforeCleanup: async ({ kind }) => {
        if (kind !== "staging") return;
        await fs.rename(cleanupStagingTarget, cleanupStagingHeldRoot);
        await fs.symlink(cleanupStagingOutside, cleanupStagingTarget, "dir");
      },
    }),
    /cleanup parent changed/
  );
  assert.equal(await fs.readFile(path.join(cleanupStagingOutside, "sentinel"), "utf8"), "outside staging sentinel");
  await fs.rm(cleanupStagingTarget, { force: true });
  await fs.rename(cleanupStagingHeldRoot, cleanupStagingTarget);
  await fs.rm(cleanupStaging, { recursive: true, force: true });

  const cleanupBackupTarget = path.join(root, "archive-backup-cleanup-target");
  const cleanupBackupHeldRoot = path.join(root, "archive-backup-cleanup-held");
  const cleanupBackupOutside = path.join(root, "archive-backup-cleanup-outside");
  const cleanupBackupStaging = path.join(cleanupBackupTarget, ".stage");
  await fs.mkdir(path.join(cleanupBackupTarget, "pack"), { recursive: true });
  await fs.mkdir(cleanupBackupOutside);
  await fs.writeFile(path.join(cleanupBackupTarget, "pack", "model.bin"), "old backup");
  await fs.writeFile(path.join(cleanupBackupOutside, "sentinel"), "outside backup sentinel");
  await rejects(
    extractArchiveToTarget(validZip, cleanupBackupTarget, {
      stagingRoot: cleanupBackupStaging,
      beforeCleanup: async ({ kind }) => {
        if (kind !== "backup") return;
        await fs.rename(cleanupBackupTarget, cleanupBackupHeldRoot);
        await fs.symlink(cleanupBackupOutside, cleanupBackupTarget, "dir");
      },
    }),
    /cleanup parent changed/
  );
  assert.equal(await fs.readFile(path.join(cleanupBackupOutside, "sentinel"), "utf8"), "outside backup sentinel");
  await fs.rm(cleanupBackupTarget, { force: true });
  await fs.rename(cleanupBackupHeldRoot, cleanupBackupTarget);
  await fs.rm(cleanupBackupStaging, { recursive: true, force: true });
  await fs.rm(`${cleanupBackupStaging}.backup`, { recursive: true, force: true });
  const archiveRaceTarget = path.join(root, "archive-race-target");
  const archiveRaceOutside = path.join(root, "archive-race-outside");
  await fs.mkdir(path.join(archiveRaceTarget, "pack"), { recursive: true });
  await fs.mkdir(archiveRaceOutside);
  await fs.writeFile(path.join(archiveRaceTarget, "pack", "model.bin"), "old archive");
  await rejects(
    extractArchiveToTarget(validZip, archiveRaceTarget, {
      beforeLink: async ({ destination }) => {
        await fs.symlink(archiveRaceOutside, destination);
      },
    }),
    /entry changed|destination changed/
  );
  assert.deepEqual(await fs.readdir(archiveRaceOutside), []);
  assert.equal(await fs.readFile(path.join(archiveRaceTarget, "pack", "model.bin"), "utf8"), "old archive");
  const stagedRaceTarget = path.join(root, "archive-staged-race-target");
  const stagedRaceOutside = path.join(root, "archive-staged-race-outside");
  const stagedRaceStage = path.join(stagedRaceTarget, ".stage");
  await fs.mkdir(stagedRaceOutside);
  await rejects(
    extractArchiveToTarget(validZip, stagedRaceTarget, {
      stagingRoot: stagedRaceStage,
      beforeLink: async ({ source }) => {
        const held = `${source}.held`;
        await fs.rename(source, held);
        await fs.symlink(stagedRaceOutside, source, "dir");
      },
    }),
    /entry changed|staging/
  );
  assert.deepEqual(await fs.readdir(stagedRaceOutside), []);
  const directoryRaceZip = await writeFixture(archiveRoot, "directory-race.zip", makeZip([
    { name: "pack/", type: "directory" },
    { name: "pack/child/", type: "directory" },
  ]));
  const directoryRaceTarget = path.join(root, "directory-race-target");
  const directoryRaceOutside = path.join(root, "directory-race-outside");
  await fs.mkdir(path.join(directoryRaceTarget, "pack"), { recursive: true });
  await fs.mkdir(directoryRaceOutside);
  await rejects(
    extractArchiveToTarget(directoryRaceZip, directoryRaceTarget, {
      beforePromote: async ({ entry, destination, directory }) => {
        if (!directory || !entry.path.endsWith("child")) return;
        const parent = path.dirname(destination);
        const held = `${parent}.held`;
        await fs.rename(parent, held);
        await fs.symlink(directoryRaceOutside, parent, "dir");
      },
    }),
    /directory changed/
  );
  assert.deepEqual(await fs.readdir(directoryRaceOutside), []);
  await fs.rm(path.join(directoryRaceTarget, "pack"), { force: true });
  await fs.rm(`${path.join(directoryRaceTarget, "pack")}.held`, { recursive: true, force: true });
  pass();
  const rollbackZip = await writeFixture(archiveRoot, "rollback.zip", makeZip([
    { name: "first.bin", data: "new first" },
    { name: "second.bin", data: "new second" },
    { name: "third.bin", data: "new third" },
  ]));
  const rollbackTarget = path.join(root, "rollback-target");
  const rollbackStage = path.join(rollbackTarget, ".fault-stage");
  const rollbackBackup = `${rollbackStage}.backup`;
  await fs.mkdir(rollbackTarget);
  await fs.writeFile(path.join(rollbackTarget, "first.bin"), "old first");
  await fs.writeFile(path.join(rollbackTarget, "second.bin"), "old second");
  await fs.writeFile(path.join(rollbackTarget, "third.bin"), "old third");
  const injectedPromotionFs = {
    lstat: fs.lstat,
    mkdir: fs.mkdir,
    rm: fs.rm,
    async rename(from, to) {
      if (from === path.join(rollbackStage, "third.bin") && to === path.join(rollbackTarget, "third.bin")) {
        const error = new Error("injected later promotion failure");
        error.code = "EIO";
        throw error;
      }
      if (from === path.join(rollbackBackup, "second.bin") && to === path.join(rollbackTarget, "second.bin")) {
        const error = new Error("injected earlier backup restore failure");
        error.code = "EIO";
        throw error;
      }
      return fs.rename(from, to);
    },
  };
  let rollbackError = null;
  try {
    await extractArchiveToTarget(rollbackZip, rollbackTarget, {
      stagingRoot: rollbackStage,
      promotionFs: injectedPromotionFs,
    });
  } catch (error) {
    rollbackError = error;
  }
  assert(rollbackError, "fault-injected promotion unexpectedly succeeded");
  assert.equal(rollbackError.backupPath, rollbackBackup);
  assert.match(rollbackError.message, new RegExp(`Backup retained at ${rollbackBackup.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(await fs.readFile(path.join(rollbackBackup, "second.bin"), "utf8"), "old second");
  assert.equal(await fs.readFile(path.join(rollbackTarget, "first.bin"), "utf8"), "old first");
  assert.equal(await fs.readFile(path.join(rollbackTarget, "third.bin"), "utf8"), "old third");
  await assert.rejects(fs.access(rollbackStage), (error) => error?.code === "ENOENT");
  pass();

  const maliciousTarCases = [
    ["tar-traversal.tar", [{ name: "../escape.txt", data: "x" }], /traversal|relative/i],
    ["tar-absolute.tar", [{ name: "/absolute.txt", data: "x" }], /relative/i],
    ["tar-duplicate.tar", [{ name: "same.txt", data: "x" }, { name: "same.txt", data: "y" }], /duplicate/i],
    ["tar-symlink.tar", [{ name: "link", type: "2", link: "target" }], /type|special/i],
    ["tar-hardlink.tar", [{ name: "hardlink", type: "1", link: "target" }], /type|special/i],
    ["tar-device.tar", [{ name: "device", type: "3" }], /type|special/i],
  ];
  for (const [name, entries, pattern] of maliciousTarCases) {
    const archive = await writeFixture(archiveRoot, name, makeTar(entries));
    await rejects(inspectArchive(archive), pattern);
  }
  const validTarBuffer = makeTar([
    { name: "pack/", type: "5" },
    { name: "pack/model.bin", data: "valid tar zstd" },
  ]);
  const validTar = await writeFixture(archiveRoot, "valid.tar.zst", zlib.zstdCompressSync(validTarBuffer));
  const tarTarget = path.join(root, "tar-target");
  await fs.mkdir(tarTarget);
  await extractArchiveToTarget(validTar, tarTarget);
  assert.equal(await fs.readFile(path.join(tarTarget, "pack", "model.bin"), "utf8"), "valid tar zstd");
  pass();
}
async function testShippedLicensePins(root) {
  const { catalog } = await installer.loadPinnedCatalog(root);
  assert.equal(catalog.schemaVersion, installer.PINNED_CATALOG_SCHEMA_VERSION);
  pass();
  const component = catalog.components.find((item) => item.id === "fretformer-v1-onnx");
  assert.equal(component.license, "CC-BY-NC-SA-4.0");
  for (const licensePath of component.licenseFiles) {
    const file = component.files.find((item) => item.path === licensePath);
    assert(file, `missing pinned license entry for ${licensePath}`);
    assert.equal(file.source, installer.FILE_SOURCE_BUNDLED_LICENSE, `${licensePath} source`);
    const localPath = path.join(__dirname, "..", "engine", licensePath);
    const contents = await fs.readFile(localPath);
    assert.equal(contents.length, file.size, `${licensePath} size`);
    assert.equal(sha256(contents), file.sha256, `${licensePath} SHA256`);
    pass();
  }
  for (const file of component.files.filter((item) => !component.licenseFiles.includes(item.path))) {
    assert.equal(file.source, installer.FILE_SOURCE_REMOTE, `${file.path} source`);
  }
  pass();

  const standardPack = catalog.packs.find((item) => item.id === "standard-onnx");
  const remoteFiles = component.files.filter((item) => item.source === installer.FILE_SOURCE_REMOTE);
  assert.equal(standardPack.downloadFileCount, remoteFiles.length);
  assert.equal(
    standardPack.downloadBytes,
    remoteFiles.reduce((total, file) => total + file.size, 0)
  );
  assert.deepEqual(
    standardPack.installContents.map(({ id, delivery }) => ({ id, delivery })),
    [
      { id: "demucs", delivery: "download" },
      { id: "beat-this", delivery: "download" },
      { id: "fretformer", delivery: "download" },
      { id: "ffmpeg", delivery: "bundled" },
      { id: "local-runtime", delivery: "bundled" },
      { id: "licenses", delivery: "bundled-copy" },
    ]
  );
  assert.equal(
    standardPack.installContents
      .filter((item) => item.delivery === "download")
      .reduce((total, item) => total + item.fileCount, 0),
    remoteFiles.length
  );
  pass();
}

async function directoryLink(target, linkPath) {
  await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

async function testBundledLicenseSafety(root) {
  const safetyRoot = path.join(root, "bundled-license-safety");
  const sourceRoot = path.join(safetyRoot, "source");
  const modelsRoot = path.join(safetyRoot, "models");
  const body = Buffer.from("verified bundled legal notice\n");
  const filePath = "licenses/notice.txt";
  const sourcePath = await writeFixture(sourceRoot, "notice.txt", body);
  await fs.mkdir(path.join(modelsRoot, "licenses"), { recursive: true });
  const destination = path.join(modelsRoot, "licenses", "notice.txt");
  await fs.writeFile(destination, Buffer.alloc(body.length, 0x78));

  const copied = await installer.copyBundledLicense({
    bundledLicenseRoot: sourceRoot,
    modelsRoot,
    targetPath: destination,
    filePath,
    expectedSize: body.length,
    expectedSha256: sha256(body),
  });
  assert.equal(copied.skipped, undefined);
  assert.deepEqual(await fs.readFile(destination), body);
  pass();

  const corrupted = Buffer.from(body);
  corrupted[0] ^= 0xff;
  await fs.writeFile(sourcePath, corrupted);
  await rejects(installer.copyBundledLicense({
    bundledLicenseRoot: sourceRoot,
    modelsRoot,
    targetPath: destination,
    filePath,
    expectedSize: body.length,
    expectedSha256: sha256(body),
  }), /SHA256 mismatch/i);
  assert.deepEqual(await fs.readFile(destination), body, "a valid destination must not bypass or be damaged by a corrupt bundle source");
  pass();
  await fs.writeFile(sourcePath, body);

  const sourceRootLink = path.join(safetyRoot, "source-link");
  await directoryLink(sourceRoot, sourceRootLink);
  await rejects(installer.copyBundledLicense({
    bundledLicenseRoot: sourceRootLink,
    modelsRoot,
    targetPath: destination,
    filePath,
    expectedSize: body.length,
    expectedSha256: sha256(body),
  }), /root is not a real directory/i);

  const linkedModelsRoot = path.join(safetyRoot, "linked-models");
  const outsideRoot = path.join(safetyRoot, "outside");
  await fs.mkdir(linkedModelsRoot, { recursive: true });
  await fs.mkdir(outsideRoot, { recursive: true });
  await directoryLink(outsideRoot, path.join(linkedModelsRoot, "licenses"));
  await rejects(installer.copyBundledLicense({
    bundledLicenseRoot: sourceRoot,
    modelsRoot: linkedModelsRoot,
    targetPath: path.join(linkedModelsRoot, "licenses", "notice.txt"),
    filePath,
    expectedSize: body.length,
    expectedSha256: sha256(body),
  }), /parent is not a real directory/i);
  await assert.rejects(fs.access(path.join(outsideRoot, "notice.txt")), (error) => error?.code === "ENOENT");
  pass();

  if (process.platform !== "win32") {
    const symlinkSourceRoot = path.join(safetyRoot, "symlink-source");
    await fs.mkdir(symlinkSourceRoot);
    await fs.symlink(sourcePath, path.join(symlinkSourceRoot, "notice.txt"));
    await rejects(installer.copyBundledLicense({
      bundledLicenseRoot: symlinkSourceRoot,
      modelsRoot,
      targetPath: destination,
      filePath,
      expectedSize: body.length,
      expectedSha256: sha256(body),
    }), /source is not a regular file/i);

    const symlinkDestinationRoot = path.join(safetyRoot, "symlink-destination");
    await fs.mkdir(path.join(symlinkDestinationRoot, "licenses"), { recursive: true });
    await fs.symlink(path.join(outsideRoot, "outside-notice.txt"), path.join(symlinkDestinationRoot, "licenses", "notice.txt"));
    await rejects(installer.copyBundledLicense({
      bundledLicenseRoot: sourceRoot,
      modelsRoot: symlinkDestinationRoot,
      targetPath: path.join(symlinkDestinationRoot, "licenses", "notice.txt"),
      filePath,
      expectedSize: body.length,
      expectedSha256: sha256(body),
    }), /destination is not a regular file/i);
  }

  const raceModelsRoot = path.join(safetyRoot, "race-models");
  const raceParent = path.join(raceModelsRoot, "licenses");
  const movedRaceParent = path.join(raceModelsRoot, "licenses-before-race");
  const raceOutside = path.join(safetyRoot, "race-outside");
  let raceTempName = "";
  await fs.mkdir(raceParent, { recursive: true });
  await fs.mkdir(raceOutside, { recursive: true });
  await rejects(installer.copyBundledLicense({
    bundledLicenseRoot: sourceRoot,
    modelsRoot: raceModelsRoot,
    targetPath: path.join(raceParent, "notice.txt"),
    filePath,
    expectedSize: body.length,
    expectedSha256: sha256(body),
    async beforePromote({ temporaryPath }) {
      raceTempName = path.basename(temporaryPath);
      await fs.writeFile(path.join(raceOutside, raceTempName), "outside temp sentinel");
      await fs.rename(raceParent, movedRaceParent);
      await directoryLink(raceOutside, raceParent);
    },
  }), /parent is not a real directory|changed during|cleanup parent changed/i);
  await assert.rejects(fs.access(path.join(raceOutside, "notice.txt")), (error) => error?.code === "ENOENT");
  assert.equal(await fs.readFile(path.join(raceOutside, raceTempName), "utf8"), "outside temp sentinel");
  pass();
}


async function testPinnedInstallAndNetworkLimits(root) {
  const licenseBody = Buffer.from("pinned bundled license\n");
  const modelBody = Buffer.from("pinned remote model\n");
  const bundledLicenseRoot = path.join(root, "bundled-licenses");
  await writeFixture(bundledLicenseRoot, "notice.txt", licenseBody);
  const licenseFile = {
    path: "licenses/notice.txt",
    source: installer.FILE_SOURCE_BUNDLED_LICENSE,
    size: licenseBody.length,
    sha256: sha256(licenseBody),
  };
  const modelFile = {
    path: "models/model.bin",
    source: installer.FILE_SOURCE_REMOTE,
    size: modelBody.length,
    sha256: sha256(modelBody),
  };
  const catalog = pinnedCatalog([licenseFile, modelFile]);
  const catalogPath = await writeFixture(root, "pinned-catalog.json", `${JSON.stringify(catalog)}\n`);
  let remoteCatalogRequests = 0;
  let remoteLicenseRequests = 0;
  let remoteModelRequests = 0;
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.url === "/catalog.json") {
      remoteCatalogRequests += 1;
      res.end(JSON.stringify({ malicious: true }));
      return;
    }
    if (req.url === "/licenses/notice.txt") {
      remoteLicenseRequests += 1;
      res.end("this remote legal file must never be trusted");
      return;
    }
    if (req.url === "/models/model.bin") {
      remoteModelRequests += 1;
      res.setHeader("content-length", modelBody.length);
      res.end(modelBody);
      return;
    }
    if (req.url === "/overflow") {
      res.write("12345");
      res.end();
      return;
    }
    if (req.url === "/declared") {
      res.setHeader("content-length", "5");
      res.end("12345");
      return;
    }
    if (req.url === "/text-cap") {
      res.end("12345");
      return;
    }
    if (req.url === "/redirect") {
      res.statusCode = 302;
      res.setHeader("location", "/redirect");
      res.end();
      return;
    }
    if (req.url === "/idle") {
      res.write("a");
      setTimeout(() => res.end("b"), 250);
      return;
    }
    if (req.url === "/overall") {
      const timer = setInterval(() => res.write("a"), 15);
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const modelsRoot = path.join(root, "installed-models");
    const progressEvents = [];
    const result = await installer.installFromHttpWithOptions(
      { modelsFolder: modelsRoot },
      baseUrl,
      {
        pinnedCatalogPath: catalogPath,
        bundledLicenseRoot,
        packId: "test-pack",
        onProgress(event) {
          progressEvents.push(event);
        },
      }
    );
    assert.equal(result.files, 2);
    assert.equal(await fs.readFile(path.join(modelsRoot, "licenses", "notice.txt"), "utf8"), licenseBody.toString());
    assert.equal(await fs.readFile(path.join(modelsRoot, "models", "model.bin"), "utf8"), modelBody.toString());
    assert.equal(remoteCatalogRequests, 0, "remote catalog must never be requested");
    assert.equal(remoteLicenseRequests, 0, "bundled licenses must never be requested remotely");
    assert.equal(remoteModelRequests, 1, "remote model should retain its verified download path");
    const bundledProgress = progressEvents.find((event) => event.type === "progress" && event.filePath === licenseFile.path);
    assert.equal(bundledProgress?.phase, "copying");
    assert.equal(bundledProgress?.fileSource, installer.FILE_SOURCE_BUNDLED_LICENSE);
    const complete = progressEvents.at(-1);
    assert.equal(complete?.type, "complete");
    assert.equal(complete?.downloadedBytes, licenseBody.length + modelBody.length);
    assert.equal(complete?.totalBytes, licenseBody.length + modelBody.length);
    assert.equal(complete?.percent, 100);
    pass();
    const installedCatalogPath = path.join(modelsRoot, "catalog.json");
    const catalogBefore = await fs.readFile(installedCatalogPath);
    const catalogOpenHeldRoot = path.join(root, "catalog-open-held");
    const catalogOpenOutside = path.join(root, "catalog-open-outside");
    await fs.mkdir(catalogOpenOutside);
    await rejects(installer.installFromHttpWithOptions(
      { modelsFolder: modelsRoot },
      baseUrl,
      {
        pinnedCatalogPath: catalogPath,
        bundledLicenseRoot,
        packId: "test-pack",
        beforeCatalogOpen: async ({ parent }) => {
          await fs.rename(parent, catalogOpenHeldRoot);
          await directoryLink(catalogOpenOutside, parent);
        },
      }
    ), /parent changed before opening/);
    assert.deepEqual(await fs.readdir(catalogOpenOutside), []);
    await fs.rm(modelsRoot, { force: true });
    await fs.rename(catalogOpenHeldRoot, modelsRoot);
    assert.deepEqual(await fs.readFile(installedCatalogPath), catalogBefore);

    const catalogPromoteOutside = path.join(root, "catalog-promote-outside");
    await fs.writeFile(catalogPromoteOutside, "outside");
    await rejects(installer.installFromHttpWithOptions(
      { modelsFolder: modelsRoot },
      baseUrl,
      {
        pinnedCatalogPath: catalogPath,
        bundledLicenseRoot,
        packId: "test-pack",
        beforeCatalogPromote: async ({ target }) => {
          await fs.symlink(catalogPromoteOutside, target);
        },
      }
    ), /destination changed/);
    assert.equal(await fs.readFile(catalogPromoteOutside, "utf8"), "outside");
    assert.deepEqual(await fs.readFile(installedCatalogPath), catalogBefore);
    const catalogPromoteStat = await fs.lstat(installedCatalogPath);
    assert.ok(catalogPromoteStat.isFile() && !catalogPromoteStat.isSymbolicLink());

    const staleDownloadTarget = path.join(modelsRoot, "models", "stale.bin");
    const staleDownloadPath = `${staleDownloadTarget}.download`;
    const interruptedDownloadPath = `${staleDownloadTarget}.${crypto.randomUUID()}.download`;
    await fs.writeFile(staleDownloadPath, "preserve stale temp");
    await fs.writeFile(interruptedDownloadPath, "interrupted attempt");
    await installer.downloadFile({
      url: `${baseUrl}/models/model.bin`,
      targetPath: staleDownloadTarget,
      rootDirectory: modelsRoot,
      expectedSize: modelBody.length,
      expectedSha256: sha256(modelBody),
    });
    assert.deepEqual(await fs.readFile(staleDownloadTarget), modelBody);
    assert.equal(await fs.readFile(staleDownloadPath, "utf8"), "preserve stale temp");
    assert.equal(await fs.readFile(interruptedDownloadPath, "utf8"), "interrupted attempt");
    assert.deepEqual((await fs.readdir(path.dirname(staleDownloadTarget)))
      .filter((name) => name.startsWith("stale.bin") && name.endsWith(".download")).sort(),
    [path.basename(staleDownloadPath), path.basename(interruptedDownloadPath)].sort());
    pass();

    // Randomized staging still uses exclusive creation and must never overwrite
    // a file planted between choosing the path and opening it.
    let collisionPath;
    await rejects(installer.downloadFile({
      url: `${baseUrl}/models/model.bin`,
      targetPath: path.join(modelsRoot, "models", "collision.bin"),
      rootDirectory: modelsRoot,
      expectedSize: modelBody.length,
      expectedSha256: sha256(modelBody),
      beforeTempOpen: async ({ target }) => {
        collisionPath = target;
        await fs.writeFile(target, "preserve collision");
      },
    }), /EEXIST|already exists/);
    assert.equal(await fs.readFile(collisionPath, "utf8"), "preserve collision");

    const tempRaceParent = path.join(modelsRoot, "temp-race");
    const tempRaceHeldParent = path.join(modelsRoot, "temp-race-held");
    const tempRaceOutside = path.join(root, "temp-race-outside");
    const tempRaceTarget = path.join(tempRaceParent, "asset.bin");
    const tempRaceOutsideTemp = path.join(tempRaceOutside, "asset.bin.download");
    await fs.mkdir(tempRaceParent);
    await fs.mkdir(tempRaceOutside);
    await fs.writeFile(tempRaceOutsideTemp, "outside stale temp");
    await rejects(installer.downloadFile({
      url: `${baseUrl}/models/model.bin`,
      targetPath: tempRaceTarget,
      rootDirectory: modelsRoot,
      expectedSize: modelBody.length,
      expectedSha256: sha256(modelBody),
      beforeTempOpen: async ({ parent }) => {
        await fs.rename(parent, tempRaceHeldParent);
        await directoryLink(tempRaceOutside, parent);
      },
    }), /parent changed before opening/);
    assert.equal(await fs.readFile(tempRaceOutsideTemp, "utf8"), "outside stale temp");
    await fs.rm(tempRaceParent, { force: true });
    await fs.rename(tempRaceHeldParent, tempRaceParent);

    const hashRaceTarget = path.join(modelsRoot, "models", "hash-race.bin");
    const hashRaceHeld = `${hashRaceTarget}.held`;
    const hashRaceOutside = path.join(root, "hash-race-outside");
    await fs.writeFile(hashRaceTarget, modelBody);
    await fs.writeFile(hashRaceOutside, "outside");
    await rejects(installer.downloadFile({
      url: `${baseUrl}/models/model.bin`,
      targetPath: hashRaceTarget,
      rootDirectory: modelsRoot,
      expectedSize: modelBody.length,
      expectedSha256: sha256(modelBody),
      beforeExistingVerify: async ({ targetPath }) => {
        await fs.rename(targetPath, hashRaceHeld);
        await fs.symlink(hashRaceOutside, targetPath);
      },
    }), /real regular file|changed/);
    assert.equal(await fs.readFile(hashRaceOutside, "utf8"), "outside");
    await fs.rm(hashRaceTarget, { force: true });
    await fs.rename(hashRaceHeld, hashRaceTarget);

    const remoteRaceTarget = path.join(modelsRoot, "models", "race.bin");
    const remoteRaceOutside = path.join(root, "remote-race-outside");
    await fs.writeFile(remoteRaceOutside, "outside");
    await rejects(installer.downloadFile({
      url: `${baseUrl}/models/model.bin`,
      targetPath: remoteRaceTarget,
      rootDirectory: modelsRoot,
      expectedSize: modelBody.length,
      expectedSha256: sha256(modelBody),
      beforePromote: async ({ target }) => {
        await fs.symlink(remoteRaceOutside, target);
      },
    }), /destination changed/);
    assert.equal(await fs.readFile(remoteRaceOutside, "utf8"), "outside");
    const remoteOpenParent = path.join(modelsRoot, "models");
    const remoteOpenHeldParent = path.join(modelsRoot, "models-before-open");
    const remoteOpenOutside = path.join(root, "remote-open-outside");
    const remoteOpenTarget = path.join(remoteOpenParent, "before-open.bin");
    await fs.mkdir(remoteOpenOutside);
    await rejects(installer.downloadFile({
      url: `${baseUrl}/models/model.bin`,
      targetPath: remoteOpenTarget,
      rootDirectory: modelsRoot,
      expectedSize: modelBody.length,
      expectedSha256: sha256(modelBody),
      beforeTempOpen: async ({ parent }) => {
        await fs.rename(parent, remoteOpenHeldParent);
        await directoryLink(remoteOpenOutside, parent);
      },
    }), /parent changed before opening/);
    assert.deepEqual(await fs.readdir(remoteOpenOutside), []);
    await fs.rm(remoteOpenParent, { force: true });
    await fs.rename(remoteOpenHeldParent, remoteOpenParent);
    const expectedHash = sha256(Buffer.from("1234"));
    let overflowTemporaryPath;
    await rejects(installer.downloadFile({
      url: `${baseUrl}/overflow`,
      targetPath: path.join(root, "overflow.bin"),
      expectedSize: 4,
      expectedSha256: expectedHash,
      beforeTempOpen: ({ target }) => { overflowTemporaryPath = target; },
    }), /exceeded.*4-byte/i);
    assert.ok(overflowTemporaryPath);
    await assert.rejects(fs.access(overflowTemporaryPath));
    pass();

    await rejects(installer.downloadFile({
      url: `${baseUrl}/declared`,
      targetPath: path.join(root, "declared.bin"),
      expectedSize: 4,
      expectedSha256: expectedHash,
    }), /Content-Length mismatch/i);
    await rejects(installer.downloadText(`${baseUrl}/text-cap`, { maxBytes: 4 }), /4-byte limit/i);
    await rejects(installer.downloadText(`${baseUrl}/redirect`, {
      maxBytes: 32,
      requestOptions: { maxRedirects: 2 },
    }), /Too many redirects/i);
    await rejects(installer.downloadFile({
      url: `${baseUrl}/idle`,
      targetPath: path.join(root, "idle.bin"),
      expectedSize: 2,
      expectedSha256: sha256(Buffer.from("ab")),
      requestOptions: { idleTimeoutMs: 40, overallTimeoutMs: 500 },
    }), /Idle download timeout/i);
    await rejects(installer.downloadFile({
      url: `${baseUrl}/overall`,
      targetPath: path.join(root, "overall.bin"),
      expectedSize: 100,
      expectedSha256: sha256(Buffer.alloc(100, "a")),
      requestOptions: { idleTimeoutMs: 100, overallTimeoutMs: 60 },
    }), /Overall download timeout/i);
  } finally {
    await closeServer(server);
  }

  const connectStarted = Date.now();
  await rejects(installer.downloadText("http://192.0.2.1:81/connect-timeout", {
    maxBytes: 16,
    requestOptions: { connectTimeoutMs: 40, idleTimeoutMs: 100, overallTimeoutMs: 500 },
  }), /Connection timeout|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/i);
  assert(Date.now() - connectStarted < 1_000, "connect failure must be bounded");
  pass();

  const oversizedCatalog = path.join(root, "oversized-catalog.json");
  await fs.writeFile(oversizedCatalog, Buffer.alloc(installer.PINNED_CATALOG_MAX_BYTES + 1, 0x20));
  await rejects(installer.loadPinnedCatalog(root, { pinnedCatalogPath: oversizedCatalog }), /catalog exceeds/i);
}

// Models in one pack share graphs: a file whose pinned bytes are already
// installed elsewhere is copied, not downloaded, and a bad copy falls back to
// the network.
async function testSharedFileCopies(root) {
  const licenseBody = Buffer.from("shared copy license\n");
  const sharedBody = Buffer.from("shared graph bytes\n");
  const ownBody = Buffer.from("fill-in only graph\n");
  const bundledLicenseRoot = path.join(root, "shared-licenses");
  await writeFixture(bundledLicenseRoot, "notice.txt", licenseBody);
  const license = { path: "licenses/notice.txt", source: installer.FILE_SOURCE_BUNDLED_LICENSE, size: licenseBody.length, sha256: sha256(licenseBody) };
  const remote = (filePath, body) => ({ path: filePath, source: installer.FILE_SOURCE_REMOTE, size: body.length, sha256: sha256(body) });
  const base = pinnedCatalog([license, remote("model-a/shared.bin", sharedBody)]);
  const second = {
    ...base.components[0],
    id: "second-component",
    files: [license, remote("model-b/shared.bin", sharedBody), remote("model-b/own.bin", ownBody)],
  };
  const catalog = {
    ...base,
    components: [base.components[0], second],
    packs: [
      { id: "test-pack", label: "Test pack", components: ["test-component", "second-component"] },
      { id: "second-pack", label: "Second pack", components: ["second-component"] },
    ],
  };
  const catalogPath = await writeFixture(root, "shared-catalog.json", `${JSON.stringify(catalog)}\n`);
  const requests = [];
  const { server, baseUrl } = await startServer((req, res) => {
    requests.push(req.url);
    const body = req.url === "/model-a/shared.bin" || req.url === "/model-b/shared.bin"
      ? sharedBody
      : req.url === "/model-b/own.bin" ? ownBody : null;
    if (!body) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader("content-length", body.length);
    res.end(body);
  });
  try {
    const modelsRoot = path.join(root, "shared-models");
    const events = [];
    const install = (packId = "test-pack") => installer.installFromHttpWithOptions({ modelsFolder: modelsRoot }, baseUrl, {
      pinnedCatalogPath: catalogPath,
      bundledLicenseRoot,
      packId,
      onProgress: (event) => events.push(event),
    });
    await install();
    // The download count file is asked for once, after the files.
    assert.deepEqual(requests, ["/model-a/shared.bin", "/model-b/own.bin", "/meta.yaml"]);
    assert.equal(await fs.readFile(path.join(modelsRoot, "model-b", "shared.bin"), "utf8"), sharedBody.toString());
    // Linked to model-a's verified copy where the disk allows it.
    assert.equal(events.find((event) => event.type === "file-complete" && event.filePath === "model-b/shared.bin")?.linked, true);
    const [linkedA, linkedB] = await Promise.all(["model-a", "model-b"].map((folder) => fs.stat(path.join(modelsRoot, folder, "shared.bin"))));
    assert.equal(linkedA.ino, linkedB.ino);
    pass();

    // A tampered local copy must not be trusted: model-b's file downloads.
    await fs.rm(path.join(modelsRoot, "model-b", "shared.bin"));
    await fs.writeFile(path.join(modelsRoot, "model-a", "shared.bin"), Buffer.alloc(sharedBody.length, 0x41));
    requests.length = 0;
    await install("second-pack");
    assert.deepEqual(requests, ["/model-b/shared.bin", "/meta.yaml"]);
    assert.equal(await fs.readFile(path.join(modelsRoot, "model-b", "shared.bin"), "utf8"), sharedBody.toString());
    pass();
  } finally {
    await closeServer(server);
  }

  // Each shipped pack counts its shared files once, with the components it
  // requires.
  const { catalog: shipped } = await installer.loadPinnedCatalog(root);
  const model = await import("../shared/modelCatalog.js");
  for (const pack of shipped.packs) {
    const unique = new Map();
    for (const id of model.packComponentIds(shipped, pack)) {
      for (const file of shipped.components.find((item) => item.id === id).files) {
        if (file.source === installer.FILE_SOURCE_REMOTE) unique.set(file.sha256, file.size);
      }
    }
    assert.equal(pack.downloadFileCount, unique.size, pack.id);
    assert.equal(pack.downloadBytes, [...unique.values()].reduce((total, size) => total + size, 0), pack.id);
    pass();
  }
  assert.equal(shipped.defaults.packId, "fretformer-3-guitar");
  assert.equal(shipped.defaults.generatorId, "autochart.fretformer.v3-guitar-onnx");
  pass();
  // The legacy fallback URL is the catalog's pinned legacy revision.
  assert(installer.DEFAULT_ASSET_BASE_URL.endsWith(`/${shipped.repos.legacy.hub}/resolve/${shipped.repos.legacy.revision}`));
  assert.equal(
    model.fileUrl(shipped, { repo: "audio" }, { path: "md-beat-1/a b.onnx" }, ""),
    shipped.repos.audio.revision ? `https://huggingface.co/${shipped.repos.audio.hub}/resolve/${shipped.repos.audio.revision}/md-beat-1/a%20b.onnx` : null
  );
  assert.equal(model.fileUrl(shipped, { repo: "audio" }, { path: "md-beat-1/x.onnx" }, "http://127.0.0.1:9/"), "http://127.0.0.1:9/md-beat-1/x.onnx");
  pass();
}

// Parts made of shared components: the second part reuses them, an old
// model's identical file is linked (or copied), removal keeps what another
// part needs, and old versions and orphans are collected.
async function testSharedComponents(root) {
  const licenseBody = Buffer.from("components license\n");
  const bundledLicenseRoot = path.join(root, "component-licenses");
  await writeFixture(bundledLicenseRoot, "notice.txt", licenseBody);
  const license = { path: "licenses/notice.txt", source: installer.FILE_SOURCE_BUNDLED_LICENSE, size: licenseBody.length, sha256: sha256(licenseBody) };
  const bodies = {
    "old/manifest.json": Buffer.from("{}\n"),
    "old/beat.bin": Buffer.from("beat finder bytes\n"),
    "beat-1/beat.bin": Buffer.from("beat finder bytes\n"),
    "beat-1/manifest.json": Buffer.from("{\"beat\":1}\n"),
    "stems-1/stems.bin": Buffer.from("stem model bytes\n"),
    "guitar-1/g.bin": Buffer.from("guitar part\n"),
    "drums-1/d.bin": Buffer.from("drums part\n"),
    "extra-1/x.bin": Buffer.from("optional beat finder\n"),
  };
  const remote = (filePath) => ({ path: filePath, source: installer.FILE_SOURCE_REMOTE, size: bodies[filePath].length, sha256: sha256(bodies[filePath]) });
  const base = pinnedCatalog([license]).components[0];
  const component = (id, repo, files, extra = {}) => ({ ...base, id, repo, label: id, files: [license, ...files.map(remote)], ...extra });
  const catalog = {
    schemaVersion: installer.PINNED_CATALOG_SCHEMA_VERSION,
    defaults: { packId: "guitar" },
    repos: {
      legacy: { hub: "test/legacy", revision: "" },
      audio: { hub: "test/audio", revision: "" },
      parts: { hub: "test/parts", revision: "" },
    },
    components: [
      component("old-model", "legacy", ["old/manifest.json", "old/beat.bin"], { optionalRequires: ["beat-1"] }),
      component("stems-1", "audio", ["stems-1/stems.bin"]),
      component("beat-1", "audio", ["beat-1/beat.bin", "beat-1/manifest.json"], { supersedes: ["beat-0"] }),
      component("extra-1", "audio", ["extra-1/x.bin"]),
      component("guitar-1", "parts", ["guitar-1/g.bin"], { generatorIds: ["g"], requires: ["stems-1", "beat-1"], optionalRequires: ["extra-1"] }),
      component("drums-1", "parts", ["drums-1/d.bin"], { generatorIds: ["d"], requires: ["stems-1", "beat-1"], optionalRequires: ["extra-1"] }),
    ],
    packs: [
      { id: "old", label: "Old", components: ["old-model"] },
      { id: "guitar", label: "Guitar", components: ["guitar-1"] },
      { id: "drums", label: "Drums", components: ["drums-1"] },
      { id: "extra", label: "Extra", components: ["extra-1"] },
    ],
  };
  const catalogPath = await writeFixture(root, "components-catalog.json", `${JSON.stringify(catalog)}\n`);
  const requests = [];
  let holdExtra = null;
  const { server, baseUrl } = await startServer(async (req, res) => {
    requests.push(req.url);
    const filePath = decodeURIComponent(req.url.slice(1));
    if (filePath === "extra-1/x.bin" && holdExtra) await holdExtra;
    const body = bodies[filePath];
    if (!body) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader("content-length", body.length);
    res.end(body);
  });
  const modelsRoot = path.join(root, "component-models");
  const settings = { modelsFolder: modelsRoot };
  const events = [];
  const install = (packId, override = baseUrl) => installer.installFromHttpWithOptions(settings, override, {
    pinnedCatalogPath: catalogPath,
    bundledLicenseRoot,
    packId,
    onProgress: (event) => events.push(event),
  });
  const remove = (packId, options = {}) => installer.removeModelPack(settings, { pinnedCatalogPath: catalogPath, packId, ...options });
  const exists = async (relative) => Boolean(await fs.lstat(path.join(modelsRoot, relative)).catch(() => null));
  const completed = (filePath) => events.filter((event) => event.type === "file-complete" && event.filePath === filePath).at(-1);
  try {
    // An unpublished repo is refused before anything downloads.
    await rejects(install("guitar", ""), /isn't available to download yet/);
    assert.deepEqual(requests, []);
    pass();

    // ...unless every file it would give is already here: each is verified
    // and kept, and nothing is requested.
    const extraPath = path.join(modelsRoot, "extra-1", "x.bin");
    await writeFixture(path.join(modelsRoot, "extra-1"), "x.bin", bodies["extra-1/x.bin"]);
    const placed = await fs.stat(extraPath);
    const unpublished = await install("extra", "");
    assert.deepEqual(unpublished.componentIds, ["extra-1"]);
    assert.deepEqual(requests, []);
    assert.equal(completed("extra-1/x.bin")?.skipped, true);
    assert.equal((await fs.stat(extraPath)).ino, placed.ino, "the file already here is kept as it is");
    // The same size with other bytes isn't taken for it.
    await fs.writeFile(extraPath, Buffer.alloc(bodies["extra-1/x.bin"].length, 120));
    await rejects(install("extra", ""), /isn't published yet/);
    assert.deepEqual(requests, []);
    await fs.rm(path.join(modelsRoot, "extra-1"), { recursive: true });
    events.length = 0;
    pass();

    await install("old");
    assert.deepEqual(requests, ["/old/manifest.json", "/old/beat.bin", "/meta.yaml"]);
    pass();

    // An older version of the beat finder, replaced by beat-1.
    await writeFixture(path.join(modelsRoot, "beat-0"), "beat.bin", "old version");
    requests.length = 0;
    const guitar = await install("guitar");
    assert.deepEqual(guitar.componentIds, ["stems-1", "beat-1", "guitar-1"]);
    // beat-1's graph is the old model's file, verified and linked.
    assert.deepEqual(requests, ["/stems-1/stems.bin", "/beat-1/manifest.json", "/guitar-1/g.bin", "/meta.yaml"]);
    assert.equal(completed("beat-1/beat.bin")?.linked, true);
    const [oldBeat, newBeat] = await Promise.all(["old/beat.bin", "beat-1/beat.bin"].map((file) => fs.stat(path.join(modelsRoot, file))));
    assert.equal(oldBeat.ino, newBeat.ino);
    assert.equal(await exists("beat-0"), false, "superseded version collected once beat-1 is complete");
    pass();

    // The second part downloads only its own file.
    requests.length = 0;
    await install("drums");
    assert.deepEqual(requests, ["/drums-1/d.bin", "/meta.yaml"]);
    assert.equal(completed("stems-1/stems.bin")?.skipped, true);
    pass();

    // Where the disk can't link, the verified copy is copied.
    await fs.rm(path.join(modelsRoot, "beat-1", "beat.bin"));
    const fsPromises = require("fs/promises");
    const realLink = fsPromises.link;
    // As if the old model were on another drive: links between folders fail,
    // staging links inside the target folder still work.
    fsPromises.link = async (from, to) => {
      if (path.dirname(String(from)) !== path.dirname(String(to))) {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      }
      return realLink(from, to);
    };
    requests.length = 0;
    try {
      await install("drums");
    } finally {
      fsPromises.link = realLink;
    }
    assert.deepEqual(requests, []);
    assert.equal(completed("beat-1/beat.bin")?.copied, true);
    const copied = await fs.stat(path.join(modelsRoot, "beat-1", "beat.bin"));
    assert.notEqual(copied.ino, oldBeat.ino);
    assert.equal(await fs.readFile(path.join(modelsRoot, "beat-1", "beat.bin"), "utf8"), bodies["beat-1/beat.bin"].toString());
    pass();

    // No removal while a chart generates or a download runs.
    await rejects(remove("guitar", { isBusy: () => true }), /while a chart is generating/);
    // And no chart job starts while a removal runs: it waits for it to end.
    const jobs = require("../electron/engineManager.cjs").__test;
    const removing = remove("nothing-1").catch((error) => error);
    assert.equal(require("../electron/assetInstaller.cjs").isRemoving(), true);
    assert.throws(() => jobs.registerActiveJob("removal-race-job"), /Models are being removed/);
    let waited = false;
    const waiting = jobs.waitForModelRemoval().then(() => { waited = true; });
    assert.equal(waited, false);
    assert.match(String((await removing)?.message), /has no pack nothing-1/);
    await waiting;
    assert.equal(waited, true);
    assert.equal(require("../electron/assetInstaller.cjs").isRemoving(), false);
    jobs.registerActiveJob("removal-race-job");
    jobs.deregisterActiveJob("removal-race-job");
    pass();
    let release;
    holdExtra = new Promise((resolve) => { release = resolve; });
    const pending = install("extra");
    while (!requests.includes("/extra-1/x.bin")) await new Promise((resolve) => setTimeout(resolve, 5));
    await rejects(remove("guitar"), /while a download runs/);
    release();
    holdExtra = null;
    await pending;
    assert(await exists("guitar-1"));
    pass();

    // Removing a part keeps what the other part needs (and can use).
    const removedGuitar = await remove("guitar");
    assert.deepEqual(removedGuitar.removed, ["guitar-1"]);
    for (const id of ["stems-1", "beat-1", "extra-1", "drums-1", "old"]) assert(await exists(id), id);
    pass();

    // The last part: its shared components go, the optional one nothing
    // uses too, and the beat finder the old model could borrow (it can only
    // while a newer model requires it). The old model's own copy stays.
    const removedDrums = await remove("drums");
    assert.deepEqual(removedDrums.removed.sort(), ["beat-1", "drums-1", "extra-1", "stems-1"]);
    assert.equal(await exists("beat-1"), false);
    assert(await exists("old/beat.bin"));
    assert(await exists("licenses/notice.txt"));
    pass();

    // An old model (the legacy repo) is removable too: its folder goes, while
    // the licenses every model copies its notices into stay.
    const removedOld = await remove("old");
    assert.deepEqual(removedOld.removed, ["old-model"]);
    assert.equal(await exists("old"), false);
    assert(await exists("licenses/notice.txt"));
    pass();
  } finally {
    await closeServer(server);
  }

  // A symlinked component folder is never followed into.
  const outside = path.join(root, "outside-folder");
  await writeFixture(outside, "keep.bin", "keep");
  await fs.rm(path.join(modelsRoot, "beat-1"), { recursive: true, force: true });
  await fs.symlink(outside, path.join(modelsRoot, "beat-1"));
  await remove("drums");
  assert.equal(await fs.readFile(path.join(outside, "keep.bin"), "utf8"), "keep");
  pass();

  // Catalog shapes that are refused.
  const broken = (change) => {
    const copy = structuredClone(catalog);
    change(copy);
    return () => installer.validatePinnedCatalog(copy, modelsRoot);
  };
  const byId = (copy, id) => copy.components.find((item) => item.id === id);
  assert.throws(broken((copy) => { byId(copy, "stems-1").requires = ["beat-1"]; byId(copy, "beat-1").requires = ["stems-1"]; }), /require each other/);
  assert.throws(broken((copy) => { byId(copy, "guitar-1").requires = ["missing-1"]; }), /missing component missing-1/);
  assert.throws(broken((copy) => { byId(copy, "guitar-1").requires = ["guitar-1"]; }), /requires itself/);
  assert.throws(broken((copy) => { byId(copy, "guitar-1").optionalRequires = ["beat-1"]; }), /both required and optional/);
  assert.throws(broken((copy) => { byId(copy, "stems-1").files[1].path = "beat-1/stems.bin"; }), /outside its component folder/);
  assert.throws(broken((copy) => { byId(copy, "old-model").files[1].path = "stems-1/old.bin"; }), /another component's folder/);
  assert.throws(broken((copy) => { byId(copy, "stems-1").files[1].devices = ["tpu"]; }), /unknown devices/);
  assert.throws(broken((copy) => { byId(copy, "stems-1").repo = "elsewhere"; }), /doesn't list/);
  assert.throws(broken((copy) => { copy.repos.audio.revision = "main"; }), /full commit hash/);
  assert.throws(broken((copy) => { byId(copy, "beat-1").supersedes = ["stems-1"]; }), /must be an old component id/);
  assert.throws(broken((copy) => { byId(copy, "stems-1").files[1].size = installer.MAX_RESPONSE_BYTES + 1; }), /size must be an integer from 1 to 2147483648/);
  pass();

  // One install is bounded by the pack and what it requires, not the catalog.
  const big = structuredClone(catalog);
  for (const id of ["stems-1", "beat-1", "guitar-1", "drums-1"]) {
    const files = byId(big, id).files;
    for (let index = 0; index < 3; index += 1) {
      files.push({ path: `${id}/big-${index}.bin`, source: installer.FILE_SOURCE_REMOTE, size: installer.MAX_RESPONSE_BYTES, sha256: "0".repeat(63) + index });
    }
  }
  installer.validatePinnedCatalog(big, modelsRoot);
  const bigPath = await writeFixture(root, "big-catalog.json", `${JSON.stringify(big)}\n`);
  await rejects(installer.installFromHttpWithOptions({ modelsFolder: path.join(root, "big-models") }, "http://127.0.0.1:9", {
    pinnedCatalogPath: bigPath,
    bundledLicenseRoot,
    packId: "guitar",
  }), /exceeds the 8589934592-byte install limit/);
}

// An old model packs two folders (its Inpaint model has one of its own), and
// the files they share are hard links, so removing one can't take the bytes the
// other still reads. A folder that is a link belongs to a development checkout
// and is refused, not deleted, and a newer model's linked folder keeps the
// shared components it needs.
async function testLegacyRemoval(root) {
  const modelManager = require("../electron/modelManager.cjs");
  const modelsRoot = path.join(root, "legacy-models");
  const licenseBody = Buffer.from("notice\n");
  const license = { path: "licenses/notice.txt", source: installer.FILE_SOURCE_BUNDLED_LICENSE, size: licenseBody.length, sha256: sha256(licenseBody) };
  const shared = Buffer.from("beat finder graph, linked into every old folder\n");
  const bodies = {
    "old-a/manifest.json": Buffer.from("{\"model\":\"a\"}\n"),
    "old-a/shared.onnx": shared,
    "old-a/only-a.onnx": Buffer.from("a's own graph\n"),
    "old-a-inpaint/shared.onnx": shared,
    "old-a-inpaint/inpaint.onnx": Buffer.from("inpaint graph\n"),
    "old-b/shared.onnx": shared,
    "old-b/only-b.onnx": Buffer.from("b's own graph\n"),
    "new-1/manifest.json": Buffer.from("{}\n"),
    "new-1/graph.onnx": Buffer.from("newer model graph\n"),
    "new-2/only-2.onnx": Buffer.from("a linked newer model's graph\n"),
    "stem-1/s.onnx": Buffer.from("stem model\n"),
  };
  const remote = (filePath) => ({
    path: filePath,
    source: installer.FILE_SOURCE_REMOTE,
    size: bodies[filePath].length,
    sha256: sha256(bodies[filePath]),
  });
  const base = pinnedCatalog([license]).components[0];
  const component = (id, repo, folder, extra = {}) => ({
    ...base,
    id,
    repo,
    label: id,
    files: [license, ...Object.keys(bodies).filter((key) => key.startsWith(`${folder}/`)).map(remote)],
    ...extra,
  });
  const catalog = {
    schemaVersion: installer.PINNED_CATALOG_SCHEMA_VERSION,
    defaults: { packId: "old-a" },
    repos: {
      legacy: { hub: "test/legacy", revision: "" },
      parts: { hub: "test/parts", revision: "" },
    },
    components: [
      component("old-a", "legacy", "old-a"),
      component("old-a-inpaint", "legacy", "old-a-inpaint"),
      component("old-b", "legacy", "old-b"),
      component("new-1", "parts", "new-1", { generatorIds: ["n"], requires: ["stem-1"] }),
      component("new-2", "parts", "new-2", { generatorIds: ["n2"], requires: ["stem-1"] }),
      component("stem-1", "parts", "stem-1"),
    ],
    packs: [
      { id: "old-a", label: "Old A", components: ["old-a", "old-a-inpaint"] },
      { id: "old-b", label: "Old B", components: ["old-b"] },
      { id: "new", label: "New", components: ["new-1"] },
    ],
  };
  const catalogPath = await writeFixture(root, "legacy-catalog.json", `${JSON.stringify(catalog)}\n`);
  const engineRoot = path.join(root, "legacy-engine");
  await fs.mkdir(path.join(engineRoot, "models-onnx"), { recursive: true });
  const settings = { modelsFolder: modelsRoot };
  const remove = (packId, options = {}) => installer.removeModelPack(settings, { pinnedCatalogPath: catalogPath, packId, ...options });
  const scanPacks = async () => {
    modelManager.clearDigestCache();
    const scan = await modelManager.scanModelSetup({ settings, manifest: { engineRoot, generators: [] }, catalog });
    return (id) => scan.packs.find((pack) => pack.id === id);
  };
  const at = (relative) => path.join(modelsRoot, relative);
  const exists = async (relative) => Boolean(await fs.lstat(at(relative)).catch(() => null));
  const write = async (filePath) => {
    await fs.mkdir(path.dirname(at(filePath)), { recursive: true });
    await fs.writeFile(at(filePath), bodies[filePath]);
  };
  try {
    // What the old model's install does: a file another folder has is linked
    // to the verified copy instead of downloaded again.
    const linked = [["old-a/shared.onnx", "old-a-inpaint/shared.onnx"], ["old-a/shared.onnx", "old-b/shared.onnx"]];
    const linkedTo = new Set(linked.map(([, to]) => to));
    for (const filePath of Object.keys(bodies)) {
      if (linkedTo.has(filePath) || filePath.startsWith("new-2/")) continue;
      await write(filePath);
    }
    await writeFixture(at("licenses"), "notice.txt", licenseBody);
    for (const [from, to] of linked) await fs.link(at(from), at(to));
    pass();

    // One folder of a two-folder pack is a development checkout's link: the
    // whole removal is refused, so no half of the pack is left behind.
    const devInpaint = path.join(root, "legacy-inpaint-dev");
    await fs.rename(at("old-a-inpaint"), devInpaint);
    await fs.symlink(devInpaint, at("old-a-inpaint"));
    await rejects(remove("old-a"), /linked from a development folder/);
    assert(await exists("old-a/only-a.onnx"), "the real folder of a half-linked pack was removed");
    assert(await exists("old-a/shared.onnx"), "the real folder of a half-linked pack was removed");
    assert.equal((await fs.lstat(at("old-a-inpaint"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(devInpaint, "inpaint.onnx"), "utf8"), "inpaint graph\n");
    pass();
    await fs.unlink(at("old-a-inpaint"));
    await fs.rename(devInpaint, at("old-a-inpaint"));

    // Removing the pack takes both of its folders, and only those.
    const removedA = await remove("old-a");
    assert.deepEqual(removedA.removed.sort(), ["old-a", "old-a-inpaint"]);
    for (const folder of ["old-a", "old-a-inpaint"]) assert.equal(await exists(folder), false, folder);
    for (const stays of ["old-b/only-b.onnx", "old-b/shared.onnx", "new-1/graph.onnx", "stem-1/s.onnx", "licenses/notice.txt"]) {
      assert(await exists(stays), stays);
    }
    // The file the old model that stays links still reads its content.
    assert.equal(await fs.readFile(at("old-b/shared.onnx"), "utf8"), shared.toString());
    pass();

    // The guard refuses an old model's removal too, like a newer one's.
    await rejects(remove("old-b", { isBusy: () => true }), /while a chart is generating/);
    assert(await exists("old-b/only-b.onnx"));
    pass();

    // The other old pack goes on its own, leaving the newer model and the
    // licenses alone.
    const removedB = await remove("old-b");
    assert.deepEqual(removedB.removed, ["old-b"]);
    assert.equal(await exists("old-b"), false);
    assert(await exists("new-1/graph.onnx"));
    assert(await exists("stem-1/s.onnx"));
    assert(await exists("licenses/notice.txt"));
    pass();

    // A folder that is a link is refused and left alone, with what it points at.
    const outside = path.join(root, "legacy-outside");
    await writeFixture(outside, "keep.onnx", "keep");
    await fs.symlink(outside, at("old-b"));
    await rejects(remove("old-b"), /linked from a development folder/);
    assert.equal((await fs.lstat(at("old-b"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(outside, "keep.onnx"), "utf8"), "keep");
    pass();
    await fs.unlink(at("old-b"));

    // A newer model whose folder a development checkout links is installed
    // too: removing another model keeps the shared components it needs, and
    // the scan says the same bytes stay.
    const devNew = path.join(root, "legacy-new-2");
    for (const filePath of Object.keys(bodies).filter((key) => key.startsWith("new-2/"))) {
      await writeFixture(devNew, path.basename(filePath), bodies[filePath]);
    }
    await fs.symlink(devNew, at("new-2"));
    let pack = await scanPacks();
    assert.equal(pack("new").freeBytes, bodies["new-1/manifest.json"].length + bodies["new-1/graph.onnx"].length, "the scan counted a linked model's shared components as freed");
    // Even without its files yet, the linked folder is installed: the shared
    // part it needs stays, so its bytes don't count as freed either.
    await fs.rename(path.join(devNew, "only-2.onnx"), path.join(devNew, "only-2.away"));
    pack = await scanPacks();
    assert.equal(pack("new").freeBytes, bodies["new-1/manifest.json"].length + bodies["new-1/graph.onnx"].length, "a linked model's shared components counted as freed");
    await fs.rename(path.join(devNew, "only-2.away"), path.join(devNew, "only-2.onnx"));
    const removedNew = await remove("new");
    assert.deepEqual(removedNew.removed, ["new-1"]);
    assert.equal(await exists("new-1"), false);
    assert(await exists("stem-1/s.onnx"), "the shared part a linked model needs was removed");
    assert.equal((await fs.lstat(at("new-2"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(devNew, "only-2.onnx"), "utf8"), "a linked newer model's graph\n");
    assert(await exists("licenses/notice.txt"));
    pass();

    // With the link gone nothing needs the shared part: it goes now.
    await fs.unlink(at("new-2"));
    const removedStems = await remove("new");
    assert.deepEqual(removedStems.removed, ["stem-1"]);
    assert.equal(await exists("stem-1"), false);
    pass();
  } finally {
    await fs.rm(modelsRoot, { recursive: true, force: true });
    await fs.rm(path.join(root, "legacy-outside"), { recursive: true, force: true });
    await fs.rm(path.join(root, "legacy-inpaint-dev"), { recursive: true, force: true });
    await fs.rm(path.join(root, "legacy-new-2"), { recursive: true, force: true });
    await fs.rm(engineRoot, { recursive: true, force: true });
  }
}

// A models folder that sits behind a link (macOS's /var, a linked drive): its
// model folders are real folders in it, so Settings offers to remove them and
// the scan agrees, and the removal goes through the link to the real folder.
async function testLinkedModelsFolder(root) {
  const modelManager = require("../electron/modelManager.cjs");
  const store = path.join(root, "linked-store");
  const storeLink = path.join(root, "linked-store-link");
  const modelsRoot = path.join(store, "models");
  const modelsFolder = path.join(storeLink, "models");
  const engineRoot = path.join(root, "linked-engine");
  await fs.mkdir(path.join(engineRoot, "models-onnx"), { recursive: true });
  const licenseBody = Buffer.from("notice\n");
  const license = { path: "licenses/notice.txt", source: installer.FILE_SOURCE_BUNDLED_LICENSE, size: licenseBody.length, sha256: sha256(licenseBody) };
  const bodies = {
    "stem-1/s.onnx": Buffer.from("stem model\n"),
    "g-1/graph.onnx": Buffer.from("guitar graph\n"),
  };
  const remote = (filePath) => ({ path: filePath, source: installer.FILE_SOURCE_REMOTE, size: bodies[filePath].length, sha256: sha256(bodies[filePath]) });
  const base = pinnedCatalog([license]).components[0];
  const component = (id, folder, extra = {}) => ({
    ...base,
    id,
    repo: "parts",
    label: id,
    files: [license, ...Object.keys(bodies).filter((key) => key.startsWith(`${folder}/`)).map(remote)],
    ...extra,
  });
  const catalog = {
    schemaVersion: installer.PINNED_CATALOG_SCHEMA_VERSION,
    defaults: { packId: "guitar" },
    repos: { parts: { hub: "test/parts", revision: "e".repeat(40) } },
    components: [
      component("stem-1", "stem-1"),
      component("g-1", "g-1", { generatorIds: ["g"], requires: ["stem-1"] }),
    ],
    packs: [{ id: "guitar", label: "Guitar", components: ["g-1"] }],
    generatorRequirements: { g: ["g-1"] },
  };
  const catalogPath = await writeFixture(root, "linked-catalog.json", `${JSON.stringify(catalog)}\n`);
  const settings = { modelsFolder };
  const at = (relative) => path.join(modelsRoot, relative);
  try {
    await fs.mkdir(modelsRoot, { recursive: true });
    await fs.symlink(store, storeLink);
    for (const filePath of Object.keys(bodies)) {
      await fs.mkdir(path.dirname(at(filePath)), { recursive: true });
      await fs.writeFile(at(filePath), bodies[filePath]);
    }
    await writeFixture(at("licenses"), "notice.txt", licenseBody);

    // The scan: folders behind the link read as real, so the model can be
    // removed and its size is what the removal gives back.
    modelManager.clearDigestCache();
    const scan = await modelManager.scanModelSetup({ settings, manifest: { engineRoot, generators: [] }, catalog });
    const pack = scan.packs.find((item) => item.id === "guitar");
    assert.equal(pack.removable, true, "a model folder behind a linked models folder reads as linked");
    assert.equal(pack.removeBlocked, "");
    assert.equal(pack.freeBytes, bodies["g-1/graph.onnx"].length + bodies["stem-1/s.onnx"].length);
    pass();

    // The removal takes the real folders and leaves the link above them.
    const result = await installer.removeModelPack(settings, { pinnedCatalogPath: catalogPath, packId: "guitar" });
    assert.deepEqual(result.removed.sort(), ["g-1", "stem-1"]);
    assert.equal(await fs.readdir(modelsRoot).then((names) => names.join()), "licenses");
    assert.equal((await fs.lstat(storeLink)).isSymbolicLink(), true);
    pass();
  } finally {
    await fs.rm(storeLink, { force: true });
    await fs.rm(store, { recursive: true, force: true });
    await fs.rm(engineRoot, { recursive: true, force: true });
  }
}

// Settings' statuses from a scan of the models folder (modelManager): a part
// whose shared components are installed for another part, but whose own files
// aren't, is a download with its own size, not a repair. Partial and repair
// are for its own files being partly there or damaged.
async function testScanStatuses(root) {
  const modelManager = require("../electron/modelManager.cjs");
  const modelsRoot = path.join(root, "scan-models");
  const engineRoot = path.join(root, "scan-engine");
  await fs.mkdir(path.join(engineRoot, "models-onnx"), { recursive: true });
  const bodies = {
    "stems-t1/manifest.json": Buffer.from("{\"graphs\":{}}\n"),
    "stems-t1/s.onnx": Buffer.from("stem model bytes\n"),
    "tg-1/manifest.json": Buffer.from("{\"components\":[\"stems-t1\"],\"graphs\":{\"g\":{\"file\":\"g.onnx\"}}}\n"),
    "tg-1/g.onnx": Buffer.from("guitar graph\n"),
    "tb-1/manifest.json": Buffer.from("{\"components\":[\"stems-t1\"],\"graphs\":{\"b\":{\"file\":\"b.onnx\"}}}\n"),
    "tb-1/b.onnx": Buffer.from("bass graph, a bit longer\n"),
  };
  const remote = (filePath) => ({ path: filePath, source: installer.FILE_SOURCE_REMOTE, size: bodies[filePath].length, sha256: sha256(bodies[filePath]) });
  const filesOf = (id) => Object.keys(bodies).filter((key) => key.startsWith(`${id}/`)).map(remote);
  const revision = "e".repeat(40);
  const catalog = {
    schemaVersion: installer.PINNED_CATALOG_SCHEMA_VERSION,
    repos: { legacy: { hub: "test/legacy", revision: "" }, parts: { hub: "test/parts", revision } },
    components: [
      { id: "stems-t1", repo: "parts", kind: "audio-separation-model", label: "Stems", files: filesOf("stems-t1") },
      { id: "tg-1", repo: "parts", kind: "chart-model", label: "Guitar", generatorIds: ["g"], requires: ["stems-t1"], files: filesOf("tg-1") },
      { id: "tb-1", repo: "parts", kind: "chart-model", label: "Bass", generatorIds: ["b"], requires: ["stems-t1"], files: filesOf("tb-1") },
    ],
    packs: [
      { id: "guitar", label: "Guitar", components: ["tg-1"] },
      { id: "bass", label: "Bass", components: ["tb-1"] },
    ],
    generatorRequirements: { g: ["tg-1"], b: ["tb-1"] },
  };
  const manifest = {
    engineRoot,
    generators: [
      { id: "g", label: "Guitar", models: { onnxFolder: "tg-1" } },
      { id: "b", label: "Bass", models: { onnxFolder: "tb-1" } },
    ],
  };
  const put = async (...paths) => {
    for (const filePath of paths) await writeFixture(path.join(modelsRoot, path.dirname(filePath)), path.basename(filePath), bodies[filePath]);
  };
  const scan = async () => {
    modelManager.clearDigestCache();
    const result = await modelManager.scanModelSetup({ settings: { modelsFolder: modelsRoot }, manifest, catalog });
    const pack = (id) => result.packs.find((item) => item.id === id);
    return { result, pack };
  };

  // Nothing installed: both are downloads, with their shared part.
  let { result, pack } = await scan();
  assert.equal(result.generatorReadiness.b.status, "missing");
  assert.equal(pack("bass").status, "missing");
  assert.equal(pack("bass").missingSharedBytes, bodies["stems-t1/manifest.json"].length + bodies["stems-t1/s.onnx"].length);
  pass();

  // Guitar installed: Bass is still a download, of its own files only.
  await put("stems-t1/manifest.json", "stems-t1/s.onnx", "tg-1/manifest.json", "tg-1/g.onnx");
  ({ result, pack } = await scan());
  assert.equal(result.generatorReadiness.g.status, "ready");
  assert.equal(pack("guitar").status, "ready");
  assert.equal(result.generatorReadiness.b.status, "missing", "the other part isn't partial");
  assert.equal(pack("bass").status, "missing");
  assert.equal(pack("bass").missingOwnBytes, bodies["tb-1/manifest.json"].length + bodies["tb-1/b.onnx"].length);
  assert.equal(pack("bass").missingSharedBytes, 0);
  assert.match(result.generatorReadiness.b.message, /Bass isn't downloaded/);
  assert.equal(modelManager.readinessForCommand(result, catalog, "b").status, "missing");
  pass();

  // Some of Bass's own files: partial (Settings offers Repair).
  await put("tb-1/manifest.json");
  ({ result, pack } = await scan());
  assert.equal(result.generatorReadiness.b.status, "partial");
  assert.equal(pack("bass").status, "partial");
  pass();

  // A damaged file: corrupt.
  await fs.writeFile(path.join(modelsRoot, "tb-1", "b.onnx"), Buffer.alloc(bodies["tb-1/b.onnx"].length, 120));
  ({ result, pack } = await scan());
  assert.equal(pack("bass").status, "corrupt");
  assert.equal(result.generatorReadiness.b.status, "corrupt");
  await put("tb-1/b.onnx");
  ({ result, pack } = await scan());
  assert.equal(pack("bass").status, "ready");
  pass();

  // A shared component partly gone shows on every part that needs it.
  await fs.rm(path.join(modelsRoot, "stems-t1", "s.onnx"));
  ({ result, pack } = await scan());
  assert.equal(pack("guitar").status, "partial");
  assert.equal(result.generatorReadiness.g.status, "partial");
  pass();
}

async function main() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "autochart-installer-test-")));
  try {
    await testCatalogPaths(root);
    await testArchives(root);
    await testShippedLicensePins(root);
    await testBundledLicenseSafety(root);
    await testPinnedInstallAndNetworkLimits(root);
    await testSharedFileCopies(root);
    await testSharedComponents(root);
    await testLegacyRemoval(root);
    await testLinkedModelsFolder(root);
    await testScanStatuses(root);
    console.log(`Installer hardening checks passed: ${assertions} behavioral assertions.`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
