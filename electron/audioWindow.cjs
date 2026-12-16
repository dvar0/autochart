// Decodes a time window of an audio file to stereo float32 at 44,100 Hz with
// the bundled FFmpeg, for live stem playback on streaming (long) songs: the
// renderer asks for the few seconds around the playhead instead of decoding
// the whole file. Windows are decoded with `-ss` before `-i` (fast seek) and
// `-t` after it; at most MAX_RUNNING decodes run at once, the rest queue, and
// a cancel marks stale windows (outside the range the renderer still wants)
// and kills their processes, so a seek never waits behind an old window.
const { isStrictChild } = require("./pathSafety.cjs");
const { stopFileReader } = require("./windowsFs.cjs");
const { spawn } = require("child_process");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");

const RATE = 44100;
const MAX_RUNNING = 2;
// Never hand the renderer more than this many seconds of float audio at once
// (120 s * 44,100 * 2 ch * 4 B = ~42 MB).
const MAX_WINDOW_SECONDS = 120;
const MAX_START_SECONDS = 24 * 3600;

function validWindow(startSeconds, durationSeconds) {
  const start = Number(startSeconds);
  const duration = Number(durationSeconds);
  if (!Number.isFinite(start) || start < 0 || start > MAX_START_SECONDS) return null;
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_WINDOW_SECONDS) return null;
  return { start, duration };
}

function overlaps(rangeStart, rangeDuration, keep) {
  for (const [from, to] of keep || []) {
    const a = Number(from);
    const b = Number(to);
    if (Number.isFinite(a) && Number.isFinite(b) && rangeStart < b && rangeStart + rangeDuration > a) return true;
  }
  return false;
}

class WindowDecoder {
  constructor() {
    this.scopes = new Map(); // scope -> Map<jobId, job>
    this.queue = [];
    this.running = 0;
    this.nextJobId = 1;
  }

  // scope: an opaque string identifying the file (its canonical path); the
  // renderer's cancels apply to one scope only. Resolves with the f32le
  // interleaved stereo samples of [start, start + duration) seconds.
  decode(scope, filePath, startSeconds, durationSeconds) {
    const window = validWindow(startSeconds, durationSeconds);
    if (!window) return Promise.reject(new Error("Invalid audio window."));
    return new Promise((resolve, reject) => {
      const job = {
        id: this.nextJobId++,
        scope: String(scope),
        filePath,
        start: window.start,
        duration: window.duration,
        stale: false,
        child: null,
        resolve,
        reject,
      };
      let entry = this.scopes.get(job.scope);
      if (!entry) {
        entry = new Map();
        this.scopes.set(job.scope, entry);
      }
      entry.set(job.id, job);
      this.queue.push(job);
      this._pump();
    });
  }

  // Marks every queued or running window of `scope` that doesn't overlap any
  // of `keep` ([fromSeconds, toSeconds] pairs) stale and kills it; they
  // reject with code "superseded".
  cancel(scope, keep) {
    const entry = this.scopes.get(String(scope));
    if (!entry) return;
    for (const job of entry.values()) {
      if (job.stale) continue;
      if (overlaps(job.start, job.duration, keep)) continue;
      job.stale = true;
      if (job.child) {
        try { job.child.kill("SIGKILL"); } catch { /* already gone */ }
      }
      this._settle(job, new Error("The audio window was superseded."));
    }
    this.queue = this.queue.filter((job) => !job.stale);
  }

  // Every window of every file (the page reloaded, closed, or the app is
  // quitting): queued ones are dropped and running decodes killed.
  cancelAll() {
    for (const scope of [...this.scopes.keys()]) this.cancel(scope, []);
  }

  // Kills queued and running decodes reading a file inside pathPrefix (a
  // project being trashed), so a Windows FFmpeg handle can't block removal.
  cancelUnderPath(pathPrefix) {
    const closing = [];
    for (const entry of [...this.scopes.values()]) {
      for (const job of [...entry.values()]) {
        if (job.stale) continue;
        if (!isStrictChild(pathPrefix, job.filePath)) continue;
        job.stale = true;
        if (job.child) closing.push(stopFileReader(job.child));
        this._settle(job, new Error("The audio window was superseded."));
      }
    }
    this.queue = this.queue.filter((job) => !job.stale);
    return Promise.all(closing);
  }

  _settle(job, error, value) {
    const entry = this.scopes.get(job.scope);
    if (entry) {
      entry.delete(job.id);
      if (!entry.size) this.scopes.delete(job.scope);
    }
    if (error) {
      if (job.stale) error.code = "superseded";
      job.reject(error);
    } else {
      job.resolve(value);
    }
  }

  _pump() {
    while (this.running < MAX_RUNNING && this.queue.length) {
      const job = this.queue.shift();
      if (job.stale) {
        this._settle(job, new Error("The audio window was superseded."));
        continue;
      }
      this.running += 1;
      const args = [
        "-hide_banner", "-loglevel", "error",
        "-ss", job.start.toFixed(6),
        "-i", job.filePath,
        "-t", job.duration.toFixed(6),
        "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(RATE),
        "-f", "f32le", "-",
      ];
      let child;
      try {
        child = spawn(resolveFfmpegPath(), args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        this.running -= 1;
        this._settle(job, err);
        continue;
      }
      job.child = child;
      let finished = false;
      const finish = () => {
        if (finished) return false;
        finished = true;
        this.running -= 1;
        job.child = null;
        return true;
      };
      const chunks = [];
      let stderr = "";
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on("error", (err) => {
        if (!finish()) return;
        this._settle(job, err.code === "ENOENT"
          ? new Error("ffmpeg is required to play stems of a streaming song.")
          : err);
        this._pump();
      });
      child.on("close", (code) => {
        if (!finish()) return;
        if (job.stale) {
          this._settle(job, new Error("The audio window was superseded."));
        } else if (code !== 0) {
          console.error(`[audio-window] FFmpeg failed (${code}): ${stderr.trim()}`);
          this._settle(job, new Error(`Could not decode the audio window (${code}).`));
        } else {
          this._settle(job, null, Buffer.concat(chunks));
        }
        this._pump();
      });
    }
  }
}

const windowDecoder = new WindowDecoder();

module.exports = { windowDecoder, validWindow, MAX_WINDOW_SECONDS, RATE };
