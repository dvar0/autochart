"use strict";

// Windows' Controlled folder access judges each program on its own: allowing
// Autochart doesn't allow the FFmpeg it runs. So on Windows FFmpeg writes to
// the temp folder and Autochart copies the finished file to where it belongs.

const fsSync = require("fs");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");

// Give FFmpeg `path`, and pass the promise of its exit through `finish`: that
// settles once the file is at dest, or fails with nothing left in temp.
function ffmpegOutput(dest, { platform = process.platform } = {}) {
  if (platform !== "win32") return { path: dest, finish: (done) => done };
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "autochart-media-"));
  const file = path.join(dir, path.basename(dest));
  return {
    path: file,
    async finish(done) {
      try {
        const result = await done;
        await fs.copyFile(file, dest);
        return result;
      } finally {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    },
  };
}

module.exports = { ffmpegOutput };
