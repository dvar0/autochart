// Reads a Standard MIDI File (a Clone Hero / Rock Band notes.mid) into its
// tracks and timed events. Only what charts use: notes, text and lyric
// events, tempo and time signatures. Times stay in ticks.

const decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { fatal: true }) : null;
const latin1 = typeof TextDecoder !== "undefined" ? new TextDecoder("latin1") : null;

// Chart text is UTF-8 in newer songs and Latin-1 in older ones.
function decodeText(bytes) {
  if (decoder) {
    try {
      return decoder.decode(bytes);
    } catch {
      return latin1 ? latin1.decode(bytes) : String.fromCharCode(...bytes);
    }
  }
  return String.fromCharCode(...bytes);
}

export function parseMidi(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  let pos = 0;
  const need = (count) => {
    if (pos + count > data.length) throw new Error("This notes.mid ends early.");
  };
  const u8 = () => {
    need(1);
    return data[pos++];
  };
  const u16 = () => (u8() << 8) | u8();
  const u32 = () => ((u8() << 24) >>> 0) + (u8() << 16) + (u8() << 8) + u8();
  const tag = () => {
    need(4);
    const text = String.fromCharCode(data[pos], data[pos + 1], data[pos + 2], data[pos + 3]);
    pos += 4;
    return text;
  };
  const vlq = () => {
    let value = 0;
    for (let i = 0; i < 4; i += 1) {
      const byte = u8();
      value = (value << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    return value;
  };

  if (tag() !== "MThd") throw new Error("This notes.mid isn't a MIDI file.");
  const headerLength = u32();
  const headerEnd = pos + headerLength;
  const format = u16();
  const trackCount = u16();
  const division = u16();
  pos = headerEnd;
  if (division & 0x8000) throw new Error("This notes.mid uses SMPTE time, which charts don't.");

  const tracks = [];
  while (tracks.length < trackCount && pos + 8 <= data.length) {
    const chunk = tag();
    const length = u32();
    const end = Math.min(data.length, pos + length);
    if (chunk !== "MTrk") {
      pos = end;
      continue;
    }
    const start = pos;
    const events = [];
    let name = "";
    let tick = 0;
    let status = 0;
    while (pos < end) {
      tick += vlq();
      let byte = u8();
      if (byte === 0xff) {
        const type = u8();
        const size = vlq();
        need(size);
        const body = data.subarray(pos, pos + size);
        pos += size;
        if (type === 0x2f) break;
        if (type >= 0x01 && type <= 0x07) {
          const text = decodeText(body);
          // A bracketed text ("[ENHANCED_OPENS]") is an event, even written as
          // a track name: the name is the first one that isn't.
          if (type === 0x03 && !name && !/^\[.*\]$/.test(text.trim())) name = text.trim();
          events.push({ tick, kind: "text", type, text });
        } else if (type === 0x51 && size === 3) {
          events.push({ tick, kind: "tempo", usPerQuarter: (body[0] << 16) | (body[1] << 8) | body[2] });
        } else if (type === 0x58 && size >= 2) {
          events.push({ tick, kind: "timeSignature", numerator: body[0], denominator: 2 ** body[1] });
        }
        continue;
      }
      if (byte === 0xf0 || byte === 0xf7) {
        const size = vlq();
        need(size);
        events.push({ tick, kind: "sysex", data: data.slice(pos, pos + size) });
        pos += size;
        continue;
      }
      // Running status: a data byte reuses the last status.
      if (byte & 0x80) status = byte;
      else pos -= 1;
      if (!status) throw new Error("This notes.mid has a broken track.");
      const command = status & 0xf0;
      const channel = status & 0x0f;
      if (command === 0x80 || command === 0x90) {
        const key = u8();
        const velocity = u8();
        const on = command === 0x90 && velocity > 0;
        events.push({ tick, kind: on ? "on" : "off", key, velocity, channel });
      } else if (command === 0xc0 || command === 0xd0) {
        u8();
      } else {
        u8();
        u8();
      }
    }
    pos = end;
    // `body`: the track as written, for tracks kept as they came.
    tracks.push({ name, events, body: data.subarray(start, end) });
  }
  return { format, division, tracks };
}

// A note-on/note-off pair per note, for keys in `keys` (a Set, or null for
// every key): { tick, length, key, velocity }. As YARG pairs them: a note-off
// closes the note-on of its own key and channel, a note-on over a note still
// held is ignored, and a note-on that never gets its note-off is dropped.
export function pairNotes(events, keys = null) {
  const open = new Map();
  const notes = [];
  for (const event of events) {
    if ((event.kind !== "on" && event.kind !== "off") || (keys && !keys.has(event.key))) continue;
    const id = `${event.key}|${event.channel}`;
    if (event.kind === "on") {
      if (!open.has(id)) open.set(id, event);
    } else if (open.has(id)) {
      const start = open.get(id);
      open.delete(id);
      notes.push({ tick: start.tick, length: Math.max(0, event.tick - start.tick), key: start.key, velocity: start.velocity });
    }
  }
  return notes.sort((a, b) => a.tick - b.tick || a.key - b.key);
}

// The song's tempo map from every track's tempo and time signature events, in
// the shape tempoMap.js builds from a .chart's SyncTrack.
export function midiSync(midi) {
  const bpms = [];
  const timeSignatures = [];
  for (const track of midi.tracks) {
    for (const event of track.events) {
      if (event.kind === "tempo" && event.usPerQuarter > 0) bpms.push({ tick: event.tick, bpm: 60e6 / event.usPerQuarter });
      else if (event.kind === "timeSignature" && event.numerator > 0) {
        timeSignatures.push({ tick: event.tick, numerator: event.numerator, denominator: event.denominator });
      }
    }
  }
  bpms.sort((a, b) => a.tick - b.tick);
  timeSignatures.sort((a, b) => a.tick - b.tick);
  return { bpms, timeSignatures };
}
