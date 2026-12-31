// A clap on each hit of the chart while it plays, to check timing by ear. Each
// clap is put on the song's own audio clock a moment ahead, so it lands with
// the song's sound and not with a frame. It has its own volume, and goes
// straight to the speakers: muting the song leaves the claps.
//
// What to clap is kept here rather than in a highway: an edit can remount the
// highway, and the new one carries on with it. A GameEngine claps once it's
// given a clapper (`attachHitClap`).

const AHEAD_SECONDS = 0.12;
const PUMP_MS = 25;
// Later than this (a stalled page), a clap is left out: a late one misleads.
const LATE_SECONDS = 0.04;
// Past a loop's end its next hit isn't the loop's, until the jump back.
const LOOP_GRACE_SECONDS = 0.15;
const SAME_HIT_SECONDS = 0.001;

let config = null;
const clappers = new Set();

/** `next`: { times, loops, volume } in chart seconds, or null for no claps. */
export function setHitClap(next) {
  const times = [];
  for (const time of [...(next?.times || [])].sort((a, b) => a - b)) {
    if (!times.length || time - times[times.length - 1] > SAME_HIT_SECONDS) times.push(time);
  }
  config = next && { times, loops: next.loops || [], volume: Math.max(0, Math.min(1, Number(next.volume) || 0)) };
  for (const clapper of clappers) clapper.retime();
}

// A short burst of noise with its loudest part at the very start, so its
// timing is the note's.
function clapBuffer(ctx) {
  const length = Math.round(ctx.sampleRate * 0.07);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let seed = 1;
  let low = 0;
  for (let i = 0; i < length; i += 1) {
    seed = (seed * 16807) % 2147483647;
    const noise = (seed / 2147483647) * 2 - 1;
    low += (noise - low) * 0.12;
    data[i] = (i ? noise - low : 1) * Math.exp(-i / (ctx.sampleRate * 0.012)) * 0.9;
  }
  return buffer;
}

class HitClapper {
  constructor(engine) {
    this.engine = engine;
    this.gain = null;
    this.buffer = null;
    this.planned = [];
    // Hits before this chart time are done with.
    this.from = 0;
    this.timer = 0;
  }

  // A clap on the very note playing starts from leaves before the song's own
  // sound does, by the output's latency: the start waits long enough for it.
  get headStart() {
    return config ? Math.min(0.5, this.engine._latency + 0.03) : 0;
  }

  // The context time a chart time's sound leaves at, together with the song's.
  _at(time) {
    const { engine } = this;
    const { voice } = engine;
    // Slowed down, the sound wanders around its ideal time by a few hundredths
    // of a second: clap where this moment of it is really heard.
    const heard = voice?.stream.heardAt?.((time + engine.chartTimeOffset + engine.chartOffset) * voice.rate);
    if (heard != null) return voice.at + heard / voice.rate;
    if (engine.streamMode) return engine.audioCtx.currentTime + (time - engine.chartTime) / engine.speed - engine._latency;
    return engine.startCtxTime + (time + engine.chartTimeOffset + engine.chartOffset - engine.playOffset) / engine.speed;
  }

  // Takes back the claps not heard yet; they're planned again from there.
  _takeBack() {
    const now = this.engine.audioCtx?.currentTime || 0;
    for (const clap of this.planned) {
      if (clap.at <= now) continue;
      try { clap.source.stop(); } catch { /* never started */ }
      clap.source.disconnect();
      this.from = Math.min(this.from, clap.time);
    }
    this.planned = [];
  }

  _run() {
    const on = Boolean(config && this.engine.running && this.engine.audioCtx);
    if (on && !this.timer) this.timer = setInterval(() => this.pump(), PUMP_MS);
    else if (!on && this.timer) {
      clearInterval(this.timer);
      this.timer = 0;
    }
    if (on) this.pump();
  }

  /** Playing from a new place (play, a seek): hits from there on clap. */
  restart() {
    this._takeBack();
    this.from = this.engine.chartTime - SAME_HIT_SECONDS;
    this._run();
  }

  /** The same place, with other hits, loops, volume or speed. */
  retime() {
    this._takeBack();
    // Turned on while playing: nothing from before now.
    if (!this.timer) this.from = this.engine.chartTime;
    if (this.gain && config) this.gain.gain.value = config.volume;
    this._run();
  }

  halt() {
    this._takeBack();
    this._run();
  }

  pump() {
    const { engine } = this;
    const ctx = engine.audioCtx;
    if (!config || !engine.running || !ctx) return;
    if (!this.gain) {
      this.gain = ctx.createGain();
      this.gain.gain.value = config.volume;
      this.gain.connect(ctx.destination);
      this.buffer = clapBuffer(ctx);
    }
    // A streamed song slowed down is stretched by the browser, which doesn't
    // say where the sound lands (0.02 to 0.16 s off): no claps, unless a stem
    // is playing in its place.
    if (engine.streamMode && engine.speed !== 1 && !engine.voice) {
      this.from = engine.chartTime;
      return;
    }
    const now = ctx.currentTime;
    this.planned = this.planned.filter((clap) => clap.at > now);
    const heard = engine.chartTime;
    const loop = config.loops.find((span) => heard >= span.start - SAME_HIT_SECONDS && heard < span.end + LOOP_GRACE_SECONDS);
    const { times } = config;
    let low = 0;
    let high = times.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (times[mid] < this.from) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < times.length; i += 1) {
      const time = times[i];
      const at = this._at(time);
      if (at > now + AHEAD_SECONDS || (loop && time >= loop.end - SAME_HIT_SECONDS)) break;
      this.from = time + SAME_HIT_SECONDS / 2;
      if (now - at > LATE_SECONDS) continue;
      const source = ctx.createBufferSource();
      source.buffer = this.buffer;
      source.connect(this.gain);
      source.start(Math.max(now, at));
      this.planned.push({ time, at: Math.max(now, at), source });
    }
  }

  dispose() {
    this._takeBack();
    if (this.timer) clearInterval(this.timer);
    this.timer = 0;
    this.gain?.disconnect();
    clappers.delete(this);
  }
}

export function attachHitClap(engine) {
  const clapper = new HitClapper(engine);
  clappers.add(clapper);
  engine.clapper = clapper;
  return clapper;
}
