// Magma .rba ("RBSF") song container reader.
// Sources:
//   http://docs.c3universe.com/rbndocs/index.php?title=Magma
//   https://rock-band-customs.gitlab.io/authoring-dtas.html
// Works over a random-access ByteSource { size, read(offset, length) }.
// Pure JavaScript, no Node APIs and no dependencies.

export const RBA_MAGIC = "RBSF";
// verify against real files: slot order of Magma v1/v2 .rba payloads.
export const RBA_SLOTS = ["songsDta", "midi", "mogg", "milo", "albumArt", "weights", "backend"];
const RBA_HEADER_SIZE = 0x40;

// verify against real files: header version range and little-endian u32
// offsets/lengths.
const RBA_VERSION_MIN = 1;
const RBA_VERSION_MAX = 10;

function asciiAt(bytes, offset, length) {
  if (offset < 0 || offset + length > bytes.length) return "";
  let text = "";
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[offset + i]);
  return text;
}

/** Whether these first bytes start a Magma .rba. */
export function isRbaMagic(bytes) {
  return Boolean(bytes && bytes.length >= 4 && asciiAt(bytes, 0, 4) === RBA_MAGIC);
}

async function readExact(source, offset, length) {
  if (length <= 0) return new Uint8Array(0);
  if (!Number.isFinite(offset) || offset < 0 || offset + length > source.size) {
    throw new Error(`.rba read out of bounds (${offset}..${offset + length} of ${source.size}).`);
  }
  const out = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const chunk = await source.read(offset + done, length - done);
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (!bytes.length) throw new Error("Unexpected end of .rba file.");
    const take = Math.min(bytes.length, length - done);
    out.set(bytes.subarray(0, take), done);
    done += take;
  }
  return out;
}

function parseRbaHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  const slots = {};
  RBA_SLOTS.forEach((name, index) => {
    slots[name] = {
      offset: view.getUint32(8 + index * 4, true),
      length: view.getUint32(0x24 + index * 4, true),
    };
  });
  return { version, slots };
}

/**
 * Opens a Magma .rba from a ByteSource.
 * Returns { version, slots, has, readSlot, readSlotSlice, streamSlot }.
 */
export async function openRba(source) {
  if (!source || typeof source.read !== "function" || !Number.isFinite(source.size)) {
    throw new TypeError("openRba needs a ByteSource with size and read(offset, length).");
  }
  if (source.size < RBA_HEADER_SIZE) throw new Error("This .rba file is too small for its header.");
  const header = await readExact(source, 0, RBA_HEADER_SIZE);
  if (!isRbaMagic(header)) throw new Error("That isn't a Magma .rba file.");
  const { version, slots } = parseRbaHeader(header);
  if (version < RBA_VERSION_MIN || version > RBA_VERSION_MAX) {
    throw new Error(`Unsupported .rba version ${version}.`);
  }
  for (const name of RBA_SLOTS) {
    const slot = slots[name];
    if (!Number.isInteger(slot.offset) || !Number.isInteger(slot.length)) {
      throw new Error(`.rba ${name} slot has an invalid offset or length.`);
    }
    if (slot.length > 0 && (slot.offset < 0 || slot.offset + slot.length > source.size)) {
      throw new Error(`.rba ${name} slot is out of bounds.`);
    }
  }

  // Spot-check the two payloads Magma always writes, so a misread header
  // fails clearly instead of returning random bytes.
  const MIDI_MAGIC = [0x4d, 0x54, 0x68, 0x64]; // "MThd"
  const midiSlot = slots.midi;
  if (midiSlot.length > 0) {
    if (midiSlot.length < 4) throw new Error(".rba midi slot is too short.");
    const head = await readExact(source, midiSlot.offset, 4);
    if (!MIDI_MAGIC.every((byte, index) => head[index] === byte)) {
      throw new Error(".rba midi slot does not start with MThd.");
    }
  }
  const moggSlot = slots.mogg;
  if (moggSlot.length > 0) {
    if (moggSlot.length < 4) throw new Error(".rba mogg slot is too short.");
    const head = await readExact(source, moggSlot.offset, 4);
    const isOgg = head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53;
    const moggVersion = (head[0] | (head[1] << 8) | (head[2] << 16) | (head[3] << 24)) >>> 0;
    if (!isOgg && moggVersion >= 0x20) {
      throw new Error(".rba mogg slot is not a MOGG or Ogg Vorbis stream.");
    }
  }

  const has = (slotName) => {
    const slot = slots[slotName];
    return Boolean(slot && slot.length > 0);
  };

  async function readSlot(slotName) {
    if (!has(slotName)) return null;
    const slot = slots[slotName];
    return readExact(source, slot.offset, slot.length);
  }

  async function readSlotSlice(slotName, start, length) {
    if (!has(slotName)) return null;
    if (!Number.isFinite(start) || start < 0) throw new RangeError(".rba slice start must be non-negative.");
    const slot = slots[slotName];
    if (start >= slot.length) return new Uint8Array(0);
    const count = Math.min(slot.length - start, Math.max(0, Number(length) || 0));
    if (count <= 0) return new Uint8Array(0);
    return readExact(source, slot.offset + start, count);
  }

  async function* streamSlot(slotName, { start = 0, chunkSize = 64 * 1024 } = {}) {
    if (!has(slotName)) return;
    if (!Number.isFinite(start) || start < 0) throw new RangeError(".rba stream start must be non-negative.");
    const size = Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : 64 * 1024;
    const slot = slots[slotName];
    for (let at = start; at < slot.length; at += size) {
      const count = Math.min(size, slot.length - at);
      yield await readExact(source, slot.offset + at, count);
    }
  }

  return { version, slots, has, readSlot, readSlotSlice, streamSlot };
}
