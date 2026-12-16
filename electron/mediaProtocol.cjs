"use strict";

const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const { mimeFromMediaFileName } = require("./mediaAssetPolicy.cjs");

const MEDIA_SCHEME = "autochart-media";

function mediaAssetUrl(projectId, fileName, revision = "") {
  const url = new URL(`${MEDIA_SCHEME}://asset/`);
  url.searchParams.set("project", String(projectId || ""));
  url.searchParams.set("file", String(fileName || ""));
  if (revision) url.searchParams.set("v", String(revision));
  return url.href;
}

function parseMediaAssetUrl(value) {
  const url = new URL(String(value || ""));
  if (url.protocol !== `${MEDIA_SCHEME}:` || url.hostname !== "asset" || url.pathname !== "/") {
    throw new Error("Invalid Autochart media URL.");
  }
  const projectId = url.searchParams.get("project") || "";
  const fileName = url.searchParams.get("file") || "";
  if (!projectId || !fileName) throw new Error("Incomplete Autochart media URL.");
  return { projectId, fileName };
}

// Engine-cache media (cached lead-in analysis audio and Demucs stems) streams
// from the same Range-capable responses as project assets, addressed by its
// path relative to the engine cache root. The main process resolves `p`
// against the canonical cache roots and rejects anything that escapes them;
// the lexical check here keeps malformed URLs from reaching the filesystem.
function mediaCacheUrl(cacheRelativePath, revision = "") {
  const url = new URL(`${MEDIA_SCHEME}://cache/`);
  url.searchParams.set("p", String(cacheRelativePath || ""));
  if (revision) url.searchParams.set("v", String(revision));
  return url.href;
}

const CACHE_REL_SEGMENT = /^[A-Za-z0-9._~-]+$/;

function parseMediaCacheUrl(value) {
  const url = new URL(String(value || ""));
  if (url.protocol !== `${MEDIA_SCHEME}:` || url.hostname !== "cache" || url.pathname !== "/") {
    throw new Error("Invalid Autochart media cache URL.");
  }
  const relPath = url.searchParams.get("p") || "";
  if (
    !relPath ||
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    path.isAbsolute(relPath) ||
    relPath.split("/").some((segment) => !CACHE_REL_SEGMENT.test(segment) || segment === "." || segment === "..")
  ) {
    throw new Error("Invalid Autochart media cache path.");
  }
  return { relPath };
}

// CORS-mode media loads (an <audio crossorigin> element) may ask first; the
// answer is static because every response already allows any origin.
function mediaPreflight() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, Origin",
      "Access-Control-Max-Age": "86400",
      "Cache-Control": "no-store",
    },
  });
}

function mediaError(status, message) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

function requestHeader(headers, name) {
  if (typeof headers?.get === "function") return headers.get(name);
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) return String(value);
  }
  return null;
}

function parseByteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) {
    throw new Error("Invalid media byte range.");
  }
  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      throw new Error("Invalid media byte range.");
    }
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= size ||
      end < start
    ) {
      throw new Error("Invalid media byte range.");
    }
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function responseHeaders(source, size) {
  return new Headers({
    "Accept-Ranges": "bytes",
    "Access-Control-Allow-Origin": "*",
    // CORS-mode media range requests read these off the response.
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Content-Type": source.mime || mimeFromMediaFileName(source.name),
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(size),
  });
}

const MEDIA_CHUNK_BYTES = 256 * 1024;
const CHANGED_MESSAGE = "Project media changed before it could be streamed.";

function identityOf(stat) {
  return {
    device: stat.dev,
    inode: stat.ino,
    size: stat.size,
    lastModified: stat.mtimeMs,
  };
}

function sameFileIdentity(stat, identity) {
  return Boolean(stat?.isFile()) &&
    stat.dev === identity.device &&
    stat.ino === identity.inode &&
    stat.size === identity.size &&
    stat.mtimeMs === identity.lastModified;
}

function withSourceRead(source, operation) {
  return typeof source.withRead === "function" ? source.withRead(operation) : operation();
}

// Opens, verifies and closes on every pull. On Windows an open file inside a
// project folder blocks renaming that folder (saves and trash), so a paused
// playback stream must hold no handle between pulls. Re-checking the canonical
// path identity on each open keeps the same replacement protection as one
// long-lived handle.
async function openValidatedMedia(source, expectedRef) {
  const noFollow = fsSync.constants.O_NOFOLLOW || 0;
  const handle = await fs.open(source.path, fsSync.constants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!sameFileIdentity(stat, expectedRef.current)) {
      const current = identityOf(stat);
      const accepted = stat.isFile() &&
        typeof source.acceptIdentity === "function" &&
        await source.acceptIdentity(expectedRef.current, current);
      if (!accepted) throw new Error(CHANGED_MESSAGE);
      expectedRef.current = current;
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function readMediaChunk(source, expectedRef, offset, length) {
  return withSourceRead(source, async () => {
    let opened;
    try {
      opened = await openValidatedMedia(source, expectedRef);
    } catch (error) {
      if (["ENOENT", "ELOOP", "ENOTDIR"].includes(error?.code)) throw new Error(CHANGED_MESSAGE);
      throw error;
    }
    try {
      if (offset < 0 || offset + length > expectedRef.current.size) throw new Error(CHANGED_MESSAGE);
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const { bytesRead } = await opened.handle.read(buffer, total, length - total, offset + total);
        if (!bytesRead) throw new Error(CHANGED_MESSAGE);
        total += bytesRead;
      }
      return buffer;
    } finally {
      await opened.handle.close().catch(() => {});
    }
  });
}

async function createMediaAssetResponse(source, request, options = {}) {
  const chunkBytes = Number.isSafeInteger(options.chunkBytes) && options.chunkBytes > 0
    ? options.chunkBytes
    : MEDIA_CHUNK_BYTES;
  const expectedRef = {
    current: {
      device: source.device,
      inode: source.inode,
      size: source.size,
      lastModified: source.lastModified,
    },
  };
  // Validate and release before returning: the response itself never keeps a
  // handle open while the consumer is paused.
  const stat = await withSourceRead(source, async () => {
    const opened = await openValidatedMedia(source, expectedRef);
    await opened.handle.close();
    return opened.stat;
  });
  let range;
  try {
    range = parseByteRange(requestHeader(request.headers, "range"), stat.size);
  } catch {
    const headers = responseHeaders(source, 0);
    headers.set("Content-Range", `bytes */${stat.size}`);
    return new Response(null, { status: 416, headers });
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? Math.max(0, stat.size - 1);
  const length = stat.size === 0 ? 0 : end - start + 1;
  const headers = responseHeaders(source, length);
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  if (request.method === "HEAD" || length === 0) {
    return new Response(null, { status: range ? 206 : 200, headers });
  }
  let offset = start;
  let closed = false;
  let controllerRef = null;
  const signal = request.signal;
  const abortBody = () => {
    if (closed) return;
    closed = true;
    if (controllerRef) {
      try { controllerRef.error(new Error("The media request was aborted.")); } catch { /* already closed */ }
    }
  };
  if (signal) {
    if (signal.aborted) abortBody();
    else signal.addEventListener?.("abort", abortBody, { once: true });
  }
  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      if (closed || signal?.aborted) {
        closed = true;
        signal?.removeEventListener?.("abort", abortBody);
        try { controller.error(new Error("The media request was aborted.")); } catch { /* already closed */ }
      }
    },
    async pull(controller) {
      if (closed) return;
      const remaining = end - offset + 1;
      if (remaining <= 0) {
        closed = true;
        signal?.removeEventListener?.("abort", abortBody);
        controller.close();
        return;
      }
      try {
        const chunk = await readMediaChunk(source, expectedRef, offset, Math.min(chunkBytes, remaining));
        if (closed) return;
        offset += chunk.length;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if (offset > end) {
          closed = true;
          signal?.removeEventListener?.("abort", abortBody);
          controller.close();
        }
      } catch (error) {
        if (!closed) {
          closed = true;
          signal?.removeEventListener?.("abort", abortBody);
          controller.error(error);
        }
      }
    },
    cancel() {
      closed = true;
      signal?.removeEventListener?.("abort", abortBody);
    },
  // Do not start another open while the consumer is paused between reads.
  }, { highWaterMark: 0 });
  return new Response(stream, {
    status: range ? 206 : 200,
    headers,
  });
}

function createMediaProtocolHandler({
  getSource,
  getPreviewSource,
  getCacheSource,
  serveSource = createMediaAssetResponse,
}) {
  if (typeof getSource !== "function" || typeof serveSource !== "function") {
    throw new Error("Media protocol dependencies are required.");
  }
  return async (request) => {
    if (request.method === "OPTIONS") return mediaPreflight();
    if (request.method !== "GET" && request.method !== "HEAD") {
      return mediaError(405, "Method not allowed");
    }
    try {
      const url = new URL(request.url);
      if (url.protocol === `${MEDIA_SCHEME}:` && url.hostname === "preview" && /^\/[a-f0-9]{64}$/.test(url.pathname)) {
        const source = await getPreviewSource?.(url.pathname.slice(1));
        if (!source) throw new Error("Unknown video preview.");
        return await serveSource(source, request);
      }
      if (url.protocol === `${MEDIA_SCHEME}:` && url.hostname === "cache") {
        const { relPath } = parseMediaCacheUrl(request.url);
        const source = await getCacheSource?.(relPath);
        if (!source) throw new Error("Unknown engine cache media.");
        return await serveSource(source, request);
      }
      const { projectId, fileName } = parseMediaAssetUrl(request.url);
      const source = await getSource(projectId, fileName);
      return await serveSource(source, request);
    } catch {
      return mediaError(404, "Media asset not found");
    }
  };
}

module.exports = {
  MEDIA_SCHEME,
  createMediaAssetResponse,
  createMediaProtocolHandler,
  mediaAssetUrl,
  mediaCacheUrl,
  parseByteRange,
  parseMediaAssetUrl,
  parseMediaCacheUrl,
};
