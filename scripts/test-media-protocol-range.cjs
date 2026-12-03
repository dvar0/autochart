#!/usr/bin/env node
// Range-request and cache-URL coverage for electron/mediaProtocol.cjs and the
// engine-cache resolvers in electron/engineManager.cjs. Run with
// node scripts/test-media-protocol-range.cjs — note that Electron-run test
// harnesses can exit 0 on failure, so this one is plain Node and checks its
// own assertions; look for the final "passed" line.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  MEDIA_SCHEME,
  createMediaAssetResponse,
  createMediaProtocolHandler,
  mediaAssetUrl,
  mediaCacheUrl,
  parseByteRange,
  parseMediaAssetUrl,
  parseMediaCacheUrl,
} = require("../electron/mediaProtocol.cjs");
const engineManager = require("../electron/engineManager.cjs");

const CONTENT = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()";

async function sourceFor(filePath, name) {
  const stat = await fs.stat(filePath);
  return {
    path: filePath,
    name,
    mime: "audio/flac",
    size: stat.size,
    lastModified: stat.mtimeMs,
    device: stat.dev,
    inode: stat.ino,
  };
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-media-range-"));
  try {
    const assetPath = path.join(root, "song.flac");
    await fs.writeFile(assetPath, CONTENT);
    const source = await sourceFor(assetPath, "song.flac");

    const userData = path.join(root, "user-data");
    const settings = { cacheFolder: path.join(root, "cache") };
    const engineDir = path.join(settings.cacheFolder, "engine");
    const cachedFile = path.join(engineDir, "jobs", "job-1", "source.flac");
    await fs.mkdir(path.dirname(cachedFile), { recursive: true });
    await fs.writeFile(cachedFile, `CACHED:${CONTENT}`);

    const handler = createMediaProtocolHandler({
      getSource: async () => source,
      getCacheSource: async (relPath) => engineManager.engineCacheMediaSource(userData, relPath, { settings }),
    });

    const assetUrl = mediaAssetUrl("proj-1", "song.flac", "rev-1");

    // --- parseByteRange units ---
    assert.deepEqual(parseByteRange("bytes=5-10", 100), { start: 5, end: 10 });
    assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
    assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
    assert.deepEqual(parseByteRange("bytes=0-999", 100), { start: 0, end: 99 });
    assert.equal(parseByteRange(null, 100), null);
    for (const bad of ["bytes=100-200", "bytes=50-20", "bytes=-", "bytes=", "bytes=a-b", "bytes=0-1,5-6"]) {
      assert.throws(() => parseByteRange(bad, 100), /Invalid media byte range/, bad);
    }

    // --- URL parsing / lexical path safety ---
    assert.deepEqual(parseMediaAssetUrl(assetUrl), { projectId: "proj-1", fileName: "song.flac" });
    assert.throws(() => parseMediaAssetUrl("autochart-media://asset/?project=p"), /Incomplete/);
    assert.throws(() => parseMediaAssetUrl("https://asset/?project=p&file=f"), /Invalid/);
    const cacheUrl = mediaCacheUrl("jobs/job-1/source.flac", "42-123");
    assert.equal(new URL(cacheUrl).hostname, "cache");
    assert.deepEqual(parseMediaCacheUrl(cacheUrl), { relPath: "jobs/job-1/source.flac" });
    for (const bad of [
      "autochart-media://cache/?p=../secret",
      "autochart-media://cache/?p=..%2Fsecret",
      "autochart-media://cache/?p=a/../../secret",
      "autochart-media://cache/?p=/etc/passwd",
      "autochart-media://cache/?p=a\\b",
      "autochart-media://cache/?p=",
      "autochart-media://cache/?p=.",
      "autochart-media://asset/?project=p&file=f",
      "https://cache/?p=a",
    ]) {
      assert.throws(() => parseMediaCacheUrl(bad), /Invalid Autochart media cache/, bad);
    }

    // --- full GET ---
    let res = await handler(new Request(assetUrl));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(res.headers.get("content-length"), String(CONTENT.length));
    assert.equal(res.headers.get("content-type"), "audio/flac");
    assert.equal(await res.text(), CONTENT);

    // --- ranged GETs ---
    res = await handler(new Request(assetUrl, { headers: { Range: "bytes=5-10" } }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 5-10/${CONTENT.length}`);
    assert.equal(res.headers.get("content-length"), "6");
    assert.equal(await res.text(), CONTENT.slice(5, 11));

    res = await handler(new Request(assetUrl, { headers: { Range: "bytes=-7" } }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes ${CONTENT.length - 7}-${CONTENT.length - 1}/${CONTENT.length}`);
    assert.equal(await res.text(), CONTENT.slice(-7));

    res = await handler(new Request(assetUrl, { headers: { Range: `bytes=${CONTENT.length - 5}-` } }));
    assert.equal(res.status, 206);
    assert.equal(await res.text(), CONTENT.slice(-5));

    res = await handler(new Request(assetUrl, { headers: { Range: "bytes=0-999999" } }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 0-${CONTENT.length - 1}/${CONTENT.length}`);
    assert.equal(await res.text(), CONTENT);

    // --- invalid ranges -> 416 with bytes */size ---
    res = await handler(new Request(assetUrl, { headers: { Range: `bytes=${CONTENT.length}-9999` } }));
    assert.equal(res.status, 416);
    assert.equal(res.headers.get("content-range"), `bytes */${CONTENT.length}`);
    res = await handler(new Request(assetUrl, { headers: { Range: "bytes=zzz" } }));
    assert.equal(res.status, 416);
    assert.equal(res.headers.get("content-range"), `bytes */${CONTENT.length}`);

    // --- HEAD (with and without range): headers, no body ---
    res = await handler(new Request(assetUrl, { method: "HEAD" }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-length"), String(CONTENT.length));
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(await res.text(), "");
    res = await handler(new Request(assetUrl, { method: "HEAD", headers: { Range: "bytes=0-3" } }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 0-3/${CONTENT.length}`);
    assert.equal(res.headers.get("content-length"), "4");
    assert.equal(await res.text(), "");

    // --- other methods rejected ---
    res = await handler(new Request(assetUrl, { method: "POST" }));
    assert.equal(res.status, 405);

    // --- unknown asset -> 404 ---
    const picky = createMediaProtocolHandler({
      getSource: async () => { throw new Error("nope"); },
    });
    res = await picky(new Request(assetUrl));
    assert.equal(res.status, 404);

    // --- engine cache URLs: resolve, serve with ranges, reject escapes ---
    const cacheInfo = await engineManager.engineCacheUrl(userData, cachedFile, { settings });
    assert.equal(cacheInfo.name, "source.flac");
    assert.equal(cacheInfo.size, `CACHED:${CONTENT}`.length);
    assert.ok(cacheInfo.url.startsWith(`${MEDIA_SCHEME}://cache/`));

    res = await handler(new Request(cacheInfo.url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(await res.text(), `CACHED:${CONTENT}`);

    res = await handler(new Request(cacheInfo.url, { headers: { Range: "bytes=7-12" } }));
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 7-12/${`CACHED:${CONTENT}`.length}`);
    assert.equal(await res.text(), `CACHED:${CONTENT}`.slice(7, 13));

    res = await handler(new Request(cacheInfo.url, { method: "HEAD" }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-length"), String(`CACHED:${CONTENT}`.length));

    // cache URL with a traversal payload never reaches the filesystem (404)
    res = await handler(new Request(`${MEDIA_SCHEME}://cache/?p=..%2F..%2Fsecret.flac`));
    assert.equal(res.status, 404);

    // absolute paths outside the cache are rejected by both resolvers
    const outsideFile = path.join(root, "outside.flac");
    await fs.writeFile(outsideFile, "secret");
    await assert.rejects(engineManager.engineCacheUrl(userData, outsideFile, { settings }), /outside the Autochart engine cache/);
    await assert.rejects(engineManager.engineCacheMediaSource(userData, "../outside.flac", { settings }), /Invalid engine cache media path/);
    await assert.rejects(engineManager.engineCacheMediaSource(userData, path.join(root, "outside.flac"), { settings }), /Invalid engine cache media path/);
    await assert.rejects(engineManager.engineCacheMediaSource(userData, "missing.flac", { settings }), /not found/);

    // a symlink as the final component is rejected (O_NOFOLLOW), like readDemucsStem
    const linkedFile = path.join(engineDir, "linked.flac");
    await fs.symlink(outsideFile, linkedFile);
    await assert.rejects(engineManager.engineCacheUrl(userData, linkedFile, { settings }), /real regular file/);
    await assert.rejects(engineManager.engineCacheMediaSource(userData, "linked.flac", { settings }), /real regular file/);

    // a symlinked directory that escapes the cache root is rejected by the
    // canonical strict-child check
    const escapeDir = path.join(engineDir, "escape");
    await fs.symlink(root, escapeDir);
    await assert.rejects(engineManager.engineCacheMediaSource(userData, "escape/outside.flac", { settings }), /escaped|outside the Autochart engine cache/);

    // the legacy cache root is accepted too
    const legacyDir = path.join(root, "legacy-cache", "engine");
    await fs.mkdir(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, "old.flac");
    await fs.writeFile(legacyFile, "legacy-audio");
    const legacyInfo = await engineManager.engineCacheUrl(userData, legacyFile, {
      settings: { ...settings, legacyCacheFolder: path.join(root, "legacy-cache") },
    });
    assert.ok(legacyInfo.url.includes("old.flac"));
    const legacyHandler = createMediaProtocolHandler({
      getSource: async () => source,
      getCacheSource: async (relPath) =>
        engineManager.engineCacheMediaSource(userData, relPath, {
          settings: { ...settings, legacyCacheFolder: path.join(root, "legacy-cache") },
        }),
    });
    res = await legacyHandler(new Request(legacyInfo.url, { headers: { Range: "bytes=0-5" } }));
    assert.equal(res.status, 206);
    assert.equal(await res.text(), "legacy");

    // readDemucsStem still works and still enforces the same boundary
    const buf = await engineManager.readDemucsStem(userData, cachedFile, { settings });
    assert.equal(buf.toString("utf8"), `CACHED:${CONTENT}`);
    await assert.rejects(engineManager.readDemucsStem(userData, outsideFile, { settings }), /outside the Autochart engine cache/);

    // serveSource is the default Range-capable response builder
    res = await createMediaAssetResponse(source, new Request(assetUrl, { headers: { Range: "bytes=1-2" } }));
    assert.equal(res.status, 206);
    assert.equal(await res.text(), CONTENT.slice(1, 3));

    console.log("media protocol range/cache: 200/206/416/HEAD ranges, cache URLs, and path-boundary security passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
