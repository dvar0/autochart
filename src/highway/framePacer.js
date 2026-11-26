// Decides which animation frames get drawn. On a fast display that keeps
// missing frames (a busy GPU), drawing every other vsync gives steady motion
// instead of uneven hitches; the clock and notes still advance every frame.
// Timestamps are the rAF callback's, in ms.

const MIN_DT = 1.5;
const MAX_DT = 250;
const SAMPLES = 60;
// Below this many Hz a display always draws every frame.
const FAST_HZ = 110;
const MISS = 1.5;
const BIG = 2.5;
const HALF_GAP = 1.75;
const ENGAGE_MISS_RATE = 0.08;
const ENGAGE_BIG = 2;
const PROBE_MISSES = 3;
const PROBE_MISS_RATE = 0.03;
const PROBE_DELAYS_MS = [5000, 10000, 20000, 30000, 60000];
const WINDOW_MS = 1000;
const SETTLE_FRAMES = 3;

export class FramePacer {
  constructor() {
    this._deltas = [];
    this._deltaAt = 0;
    this.interval = 0;
    this.half = false;
    this.probing = false;
    this._probeStep = 0;
    this._untilProbe = 0;
    this.frames = 0;
    this.draws = 0;
    this.engaged = 0;
    this.restart();
  }

  // After play, seek or a speed change: the next frame draws, and the next
  // few aren't judged. The refresh estimate and the half rate carry over.
  restart() {
    this._prevTs = null;
    this._lastDrawTs = -Infinity;
    this._settle = SETTLE_FRAMES;
    this._resetWindow();
  }

  _resetWindow() {
    this._winMs = 0;
    this._winFrames = 0;
    this._winMisses = 0;
    this._winBig = 0;
  }

  _estimate() {
    const sorted = this._deltas.slice().sort((a, b) => a - b);
    this.interval = sorted[Math.floor(sorted.length * 0.15)] || 0;
  }

  _engage() {
    this.half = true;
    this.probing = false;
    this.engaged += 1;
    this._untilProbe = PROBE_DELAYS_MS[this._probeStep];
    this._resetWindow();
  }

  _backToHalf() {
    this._probeStep = Math.min(this._probeStep + 1, PROBE_DELAYS_MS.length - 1);
    this.half = true;
    this.probing = false;
    this._untilProbe = PROBE_DELAYS_MS[this._probeStep];
    this._resetWindow();
  }

  // Returns true when this frame should be drawn.
  frame(ts, hidden = false) {
    this.frames += 1;
    if (hidden || !Number.isFinite(ts)) {
      this._prevTs = null;
      return this._draw(ts);
    }
    const prev = this._prevTs;
    this._prevTs = ts;
    if (prev == null) return this._draw(ts);
    const dt = ts - prev;
    if (dt < MIN_DT || dt >= MAX_DT) {
      if (dt >= MAX_DT) this._lastDrawTs = -Infinity;
      return this._draw(ts);
    }
    if (this._deltas.length < SAMPLES) this._deltas.push(dt);
    else this._deltas[this._deltaAt] = dt;
    this._deltaAt = (this._deltaAt + 1) % SAMPLES;
    if (this._deltas.length >= 20 && (this._deltas.length < SAMPLES || this._deltaAt % 10 === 0)) this._estimate();
    if (this._settle > 0) this._settle -= 1;
    else this._judge(dt);
    if (this.half && ts - this._lastDrawTs < HALF_GAP * this.interval) return false;
    return this._draw(ts);
  }

  _draw(ts) {
    this._lastDrawTs = ts;
    this.draws += 1;
    return true;
  }

  _judge(dt) {
    const T = this.interval;
    if (!T) return;
    if (T * FAST_HZ > 1000) {
      // A slow display (or the window moved to one): always full rate.
      if (this.half || this.probing) {
        this.half = false;
        this.probing = false;
        this._probeStep = 0;
      }
      return;
    }
    const miss = dt > MISS * T;
    const big = dt > BIG * T;
    if (this.half) {
      this._untilProbe -= dt;
      if (this._untilProbe <= 0) {
        this.half = false;
        this.probing = true;
        this._resetWindow();
      }
      return;
    }
    this._winMs += dt;
    this._winFrames += 1;
    if (miss) this._winMisses += 1;
    if (big) this._winBig += 1;
    if (this.probing) {
      if (this._winMisses >= PROBE_MISSES || this._winBig > 0) return this._backToHalf();
      if (this._winMs >= WINDOW_MS) {
        if (this._winMisses / this._winFrames < PROBE_MISS_RATE) {
          this.probing = false;
          this._probeStep = 0;
          this._resetWindow();
        } else this._backToHalf();
      }
      return;
    }
    if (this._winBig >= ENGAGE_BIG) return this._engage();
    if (this._winMs >= WINDOW_MS) {
      if (this._winMisses / this._winFrames > ENGAGE_MISS_RATE) return this._engage();
      this._resetWindow();
    }
  }

  get state() {
    return {
      interval: this.interval,
      half: this.half,
      probing: this.probing,
      probeStep: this._probeStep,
      untilProbe: this._untilProbe,
      frames: this.frames,
      draws: this.draws,
      engaged: this.engaged,
    };
  }
}
