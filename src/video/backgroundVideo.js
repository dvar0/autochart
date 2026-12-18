// Background video frames for the compositor.
// - VideoBackgroundSource (export worker): demuxes with mediabunny and decodes
//   WebCodecs frames at the output size, with an optimized sequential iterator
//   for the export frame times.
// - VideoElementBackgroundSource (live preview): plays the stage's video URL
//   through a hidden <video> element, so the preview stays fast while the
//   compositor draws its current frame.
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from "mediabunny";

export class VideoBackgroundSource {
  constructor(bytes, width, height) {
    this.bytes = bytes || null;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.input = null;
    this.track = null;
    this.sink = null;
    this.duration = 0;
    this.ready = false;
    this.failed = false;
  }

  async prepare() {
    if (!this.bytes || this.ready || this.failed) return this.ready;
    try {
      const bytes = this.bytes instanceof Uint8Array ? this.bytes : new Uint8Array(this.bytes);
      const blob = new Blob([bytes]);
      this.input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
      const track = await this.input.getPrimaryVideoTrack();
      if (!track) {
        this.failed = true;
        return false;
      }
      const decodable = await track.canDecode();
      if (!decodable) {
        this.failed = true;
        return false;
      }
      this.track = track;
      try {
        this.duration = (await this.input.computeDuration([track])) || 0;
      } catch {
        try {
          this.duration = (await track.computeDuration()) || 0;
        } catch {
          this.duration = 0;
        }
      }
      this.sink = new CanvasSink(track, {
        width: this.width,
        height: this.height,
        fit: "cover",
        // Reuse two canvases for decoded frames instead of allocating one per
        // frame, and release them with the sink.
        poolSize: 2,
      });
      this.ready = true;
      return true;
    } catch {
      this.failed = true;
      this.dispose();
      return false;
    }
  }

  // Frames for monotonically sorted timestamps (seconds), decoding each
  // source frame at most once.
  canvasesAt(timestamps) {
    if (!this.ready || !this.sink) return null;
    return this.sink.canvasesAtTimestamps(timestamps);
  }

  // The video frame at `mediaTime` (seconds on the video's own timeline),
  // looping like the stage's <video loop> does.
  async frameCanvas(mediaTime) {
    if (!this.ready || !this.sink) return null;
    const time = this._wrap(mediaTime);
    try {
      const wrapped = await this.sink.getCanvas(time);
      return wrapped?.canvas || null;
    } catch {
      return null;
    }
  }

  _wrap(mediaTime) {
    let time = Number.isFinite(mediaTime) ? mediaTime : 0;
    if (this.duration > 0.01) time = ((time % this.duration) + this.duration) % this.duration;
    return Math.max(0, time);
  }

  dispose() {
    try {
      this.input?.dispose?.();
    } catch {
      // already closed
    }
    this.input = null;
    this.track = null;
    this.sink = null;
    this.ready = false;
  }
}

export class VideoElementBackgroundSource {
  constructor(url) {
    this.url = url;
    this.video = null;
    this.duration = 0;
    this.ready = false;
    this.playing = false;
    this.seekToken = 0;
  }

  prepare() {
    if (this.ready) return Promise.resolve(true);
    if (typeof document === "undefined" || !this.url) return Promise.resolve(false);
    return new Promise((resolve) => {
      const video = document.createElement("video");
      this.video = video;
      video.muted = true;
      video.playsInline = true;
      video.loop = true;
      video.preload = "auto";
      if (!/^blob:/i.test(String(this.url))) video.crossOrigin = "anonymous";
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ready = ok;
        if (!ok) this.dispose();
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 15000);
      video.addEventListener("loadeddata", () => {
        this.duration = Number.isFinite(video.duration) ? video.duration : 0;
        finish(true);
      }, { once: true });
      video.addEventListener("error", () => finish(false), { once: true });
      video.src = this.url;
      try {
        video.load();
      } catch {
        finish(false);
      }
    });
  }

  _wrap(mediaTime) {
    let time = Number.isFinite(mediaTime) ? mediaTime : 0;
    const duration = this.duration > 0.01 ? this.duration : this.video?.duration;
    if (Number.isFinite(duration) && duration > 0.01) {
      time = ((time % duration) + duration) % duration;
    }
    return Math.max(0, time);
  }

  setPlaying(playing) {
    const next = Boolean(playing);
    this.playing = next;
    const video = this.video;
    if (!video) return;
    if (next) {
      video.play().catch(() => {});
    } else {
      try {
        video.pause();
      } catch {
        // already paused
      }
    }
  }

  // Put the video at the frame for this song time (start of playback / seek).
  syncTo(mediaTime) {
    const video = this.video;
    if (!video || !this.ready) return;
    const time = this._wrap(mediaTime);
    if (Math.abs(video.currentTime - time) > 0.06) {
      try {
        video.currentTime = time;
      } catch {
        // metadata not ready yet
      }
    }
    if (this.playing) video.play().catch(() => {});
  }

  async frameCanvas(mediaTime) {
    const video = this.video;
    if (!this.ready || !video) return null;
    const time = this._wrap(mediaTime);
    if (this.playing) {
      if (Math.abs(video.currentTime - time) > 0.4) {
        try {
          video.currentTime = time;
        } catch {
          // ignore
        }
      }
      if (video.paused) video.play().catch(() => {});
    } else if (Math.abs(video.currentTime - time) > 0.05) {
      await this._seek(time);
    }
    return video.readyState >= 2 ? video : null;
  }

  _seek(time) {
    const video = this.video;
    const token = ++this.seekToken;
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        video.removeEventListener("seeked", onSeeked);
        clearTimeout(timer);
        resolve();
      };
      const onSeeked = () => {
        if (token === this.seekToken) finish();
      };
      const timer = setTimeout(finish, 300);
      video.addEventListener("seeked", onSeeked, { once: true });
      try {
        video.currentTime = time;
      } catch {
        finish();
      }
    });
  }

  dispose() {
    const video = this.video;
    this.video = null;
    this.ready = false;
    this.playing = false;
    if (!video) return;
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // already released
    }
  }
}
