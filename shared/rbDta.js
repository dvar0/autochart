// Harmonix DataArray (songs.dta) parser, serializer and Rock Band song
// extractor.
// Sources:
//   https://milo.ipg.pw/index.php/Songs.dta
//   https://rock-band-customs.gitlab.io/authoring-dtas.html
// Pure JavaScript, no Node APIs and no dependencies.

const DTA_DEFINED_SYMBOLS = new Set(["HX_XBOX", "HX_X360", "kDataUnhandled"]);
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const SAFE_SYMBOL_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.\-+]*$/;

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function decodeLatin1(bytes) {
  try {
    return new TextDecoder("windows-1252").decode(bytes);
  } catch {
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return text;
  }
}

function decodeDta(input) {
  if (typeof input === "string") {
    const match = /\(\s*encoding\s+([A-Za-z0-9_-]+)/.exec(input);
    const explicit = match ? match[1].toLowerCase() : "";
    const encoding = explicit === "latin1" || explicit === "iso-8859-1" || explicit === "windows-1252" ? "latin1" : "utf8";
    return { text: stripBom(input), encoding };
  }
  if (!(input instanceof Uint8Array)) input = new Uint8Array(input);
  if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
    return { text: new TextDecoder("utf-8").decode(input.subarray(3)), encoding: "utf8" };
  }
  const preview = decodeLatin1(input);
  const match = /\(\s*encoding\s+([A-Za-z0-9_-]+)/.exec(preview);
  const explicit = match ? match[1].toLowerCase() : "";
  if (explicit === "latin1" || explicit === "iso-8859-1" || explicit === "windows-1252") {
    return { text: preview, encoding: "latin1" };
  }
  if (explicit === "utf8" || explicit === "utf-8") {
    return { text: new TextDecoder("utf-8").decode(input), encoding: "utf8" };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(input), encoding: "utf8" };
  } catch {
    return { text: preview, encoding: "latin1" };
  }
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v";
}

function skipQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function parseDtaDetailed(input) {
  const { text, encoding } = decodeDta(input);
  const root = [];
  const stack = [];
  const defined = new Set(DTA_DEFINED_SYMBOLS);
  const conditionals = [];
  let active = true;
  let i = 0;

  const append = (node) => {
    if (stack.length) stack[stack.length - 1].items.push(node);
    else root.push(node);
  };

  while (i < text.length) {
    const ch = text[i];
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === ";") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? text.length : close + 2;
      continue;
    }
    if (ch === "#") {
      let end = i;
      while (end < text.length && text[end] !== "\n") end += 1;
      const line = text.slice(i, end).trim();
      const directive = /^#\s*([A-Za-z_]+)(?:\s+([^\s;]+))?/.exec(line);
      if (directive) {
        const name = directive[1].toLowerCase();
        const arg = directive[2] || "";
        if (name === "ifdef" || name === "ifndef") {
          const has = defined.has(arg);
          const condition = name === "ifdef" ? has : !has;
          conditionals.push({ parentActive: active, condition, active: active && condition, elseSeen: false });
          active = active && condition;
        } else if (name === "else") {
          const top = conditionals[conditionals.length - 1];
          if (top && !top.elseSeen) {
            top.elseSeen = true;
            top.active = top.parentActive && !top.condition;
            active = top.active;
          }
        } else if (name === "endif") {
          conditionals.pop();
          active = conditionals.length ? conditionals[conditionals.length - 1].active : true;
        } else if (name === "define" && active && arg) {
          defined.add(arg);
        } else if (name === "undef" && active && arg) {
          defined.delete(arg);
        }
      }
      i = end;
      continue;
    }

    if (!active) {
      if (ch === '"' || ch === "'") {
        i = skipQuoted(text, i);
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "(") {
      const list = { type: "list", items: [] };
      append(list);
      stack.push(list);
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (!stack.length) throw new Error(`Unbalanced ')' in DataArray at offset ${i}.`);
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let value = "";
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (c === "\\") {
          const next = text[i + 1];
          if (next === "q") value += '"';
          else if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else if (next === "\\") value += "\\";
          else if (next !== undefined) value += next;
          i += 2;
          continue;
        }
        value += c;
        i += 1;
      }
      if (!closed) throw new Error("Unclosed string in DataArray.");
      append({ type: "string", value });
      continue;
    }
    if (ch === "'") {
      i += 1;
      let value = "";
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === "'") {
          i += 1;
          closed = true;
          break;
        }
        if (c === "\\") {
          const next = text[i + 1];
          if (next === "'") value += "'";
          else if (next === "\\") value += "\\";
          else if (next !== undefined) value += next;
          i += 2;
          continue;
        }
        value += c;
        i += 1;
      }
      if (!closed) throw new Error("Unclosed single-quoted symbol in DataArray.");
      append({ type: "symbol", value });
      continue;
    }

    let start = i;
    while (i < text.length) {
      const c = text[i];
      if (isWhitespace(c) || c === "(" || c === ")" || c === '"' || c === "'" || c === ";") break;
      if (c === "/" && text[i + 1] === "*") break;
      i += 1;
    }
    if (i === start) {
      i += 1;
      continue;
    }
    const token = text.slice(start, i);
    if (NUMBER_PATTERN.test(token)) {
      append({ type: "number", value: Number(token), raw: token });
    } else {
      append({ type: "symbol", value: token });
    }
  }
  if (stack.length) throw new Error("Unclosed '(' in DataArray.");
  return { nodes: root, encoding };
}

/** Parses songs.dta text or bytes into a list of AST nodes. */
export function parseDta(input) {
  return parseDtaDetailed(input).nodes;
}

function escapeString(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\q")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function serializeSymbol(value) {
  const text = String(value);
  if (SAFE_SYMBOL_PATTERN.test(text) && !NUMBER_PATTERN.test(text)) return text;
  return `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Serializes DTA AST nodes back to text. */
export function serializeDta(nodes, { indent = 2 } = {}) {
  const pad = " ".repeat(Math.max(0, Number(indent) || 0));
  const scalar = (node) => {
    if (node.type === "string") return `"${escapeString(node.value)}"`;
    if (node.type === "number") return node.raw !== undefined ? String(node.raw) : String(node.value);
    if (node.type === "symbol") return serializeSymbol(node.value);
    return "";
  };
  const render = (node, depth) => {
    if (node.type !== "list") return scalar(node);
    if (!node.items.length) return "()";
    if (node.items.every((item) => item.type !== "list")) {
      return `(${node.items.map(scalar).join(" ")})`;
    }
    const inner = node.items.map((item) => `${pad.repeat(depth + 1)}${render(item, depth + 1)}`);
    return `(\n${inner.join("\n")}\n${pad.repeat(depth)})`;
  };
  const text = nodes.map((node) => render(node, 0)).join("\n");
  return text ? `${text}\n` : "";
}

function headKey(node) {
  if (!node || node.type !== "list" || !node.items.length) return "";
  const head = node.items[0];
  if (!head || (head.type !== "symbol" && head.type !== "string")) return "";
  return String(head.value);
}

function propOf(listNode, key) {
  if (!listNode || listNode.type !== "list") return null;
  for (const item of listNode.items) {
    if (item && item.type === "list" && headKey(item) === key) return item;
  }
  return null;
}

function valueNodes(prop) {
  return prop ? prop.items.slice(1) : [];
}

function scalarValue(node) {
  if (!node) return undefined;
  if (node.type === "string" || node.type === "symbol" || node.type === "number") return node.value;
  if (node.type === "list") {
    for (const item of node.items) {
      const value = scalarValue(item);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function propScalar(prop) {
  return scalarValue(valueNodes(prop)[0]);
}

function textProp(prop) {
  const value = propScalar(prop);
  return value === undefined || value === null ? "" : String(value);
}

function numberProp(prop) {
  const value = propScalar(prop);
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function boolProp(prop, fallback) {
  if (!prop) return fallback;
  const value = propScalar(prop);
  if (value === undefined) return fallback;
  if (typeof value === "number") return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (text === "true" || text === "1" || text === "yes" || text === "on") return true;
  if (text === "false" || text === "0" || text === "no" || text === "off") return false;
  return fallback;
}

function collectNumbers(node, out = []) {
  if (!node) return out;
  if (node.type === "number") {
    out.push(node.value);
  } else if (node.type === "list") {
    for (const item of node.items) collectNumbers(item, out);
  }
  return out;
}

function numbersOf(node) {
  if (!node) return [];
  return collectNumbers({ type: "list", items: valueNodes(node) });
}

const TRACK_KEYS = ["drum", "bass", "guitar", "vocals", "keys"];
const RANK_KEYS = ["band", "guitar", "bass", "drum", "vocals", "keys", "real_guitar", "real_bass", "real_keys"];

function extractTracks(songNode, block) {
  const tracks = {};
  for (const key of TRACK_KEYS) tracks[key] = [];
  const prop = propOf(songNode, "tracks") || propOf(block, "tracks");
  if (!prop) return tracks;
  const visit = (listNode) => {
    if (!listNode || listNode.type !== "list") return;
    for (const item of listNode.items) {
      if (!item || item.type !== "list" || !item.items.length) continue;
      const key = headKey(item);
      if (TRACK_KEYS.includes(key)) {
        tracks[key] = collectNumbers({ type: "list", items: item.items.slice(1) });
      } else {
        visit(item);
      }
    }
  };
  visit(prop);
  return tracks;
}

function extractRanks(songNode, block) {
  const ranks = {};
  for (const key of RANK_KEYS) ranks[key] = 0;
  const prop = propOf(block, "rank") || propOf(songNode, "rank");
  if (!prop) return ranks;
  const visit = (listNode) => {
    if (!listNode || listNode.type !== "list") return;
    for (const item of listNode.items) {
      if (!item || item.type !== "list" || !item.items.length) continue;
      const key = headKey(item);
      if (RANK_KEYS.includes(key)) {
        const numbers = collectNumbers({ type: "list", items: item.items.slice(1) });
        ranks[key] = numbers.length ? numbers[0] : 0;
      } else {
        visit(item);
      }
    }
  };
  visit(prop);
  return ranks;
}

const CONTROL_LISTS = new Set([
  "encoding", "song_version", "songs", "preview", "permitted_difficulties",
  "solo_high_band", "solo_low_band",
]);

function collectSongBlocks(nodes) {
  const blocks = [];
  for (const node of nodes) {
    if (!node || node.type !== "list" || !node.items.length) continue;
    const head = headKey(node);
    if (!head) continue;
    if (head === "songs") {
      for (const child of node.items.slice(1)) {
        if (child && child.type === "list" && child.items.length && headKey(child)) {
          blocks.push({ shortName: headKey(child), node: child });
        }
      }
    } else if (!CONTROL_LISTS.has(head) && node.items.some((item) => item && item.type === "list")) {
      blocks.push({ shortName: head, node });
    }
  }
  return blocks;
}

function extractSong(blockInfo, encoding) {
  const block = blockInfo.node;
  const songNode = propOf(block, "song");
  const metaProp = (key) => propOf(block, key);
  const songFirstProp = (key) => propOf(songNode, key) || propOf(block, key);

  const songIdProp = propOf(block, "song_id") || propOf(songNode, "song_id");
  const songIdValue = propScalar(songIdProp);
  const yearReleased = numberProp(metaProp("year_released"));
  const yearRecorded = numberProp(metaProp("year_recorded"));
  const previewNumbers = numbersOf(songFirstProp("preview"));
  const songNameProp = propOf(songNode, "name");
  const subGenreProp = metaProp("sub_genre") || metaProp("subgenre");

  return {
    shortName: blockInfo.shortName,
    songId: songIdValue === undefined ? null : songIdValue,
    name: textProp(metaProp("name")),
    artist: textProp(metaProp("artist")),
    album: textProp(metaProp("album_name") || metaProp("album")),
    trackNumber: numberProp(metaProp("album_track_number")),
    year: yearReleased !== null ? yearReleased : yearRecorded,
    genre: textProp(metaProp("genre")),
    subGenre: textProp(subGenreProp),
    author: textProp(metaProp("author")),
    master: boolProp(metaProp("master"), true),
    songLengthMs: numberProp(songFirstProp("song_length")),
    previewStartMs: previewNumbers.length > 0 ? previewNumbers[0] : null,
    previewEndMs: previewNumbers.length > 1 ? previewNumbers[1] : null,
    vocalParts: numberProp(songFirstProp("vocal_parts")) ?? 0,
    hopoThreshold: numberProp(songFirstProp("hopo_threshold")),
    drumBank: textProp(songFirstProp("drum_bank")),
    encoding,
    songPath: songNameProp ? textProp(songNameProp) : "",
    tracks: extractTracks(songNode, block),
    pans: numbersOf(songFirstProp("pans")),
    vols: numbersOf(songFirstProp("vols")),
    cores: numbersOf(songFirstProp("cores")),
    crowdChannels: numbersOf(songFirstProp("crowd_channels")),
    ranks: extractRanks(songNode, block),
    hasAlbumArt: boolProp(metaProp("album_art") || propOf(songNode, "album_art"), false),
  };
}

/**
 * Extracts every Rock Band song block from songs.dta into a normalized
 * plain object (see the module plan for the fields).
 */
export function extractRbSongs(input) {
  const { nodes, encoding } = parseDtaDetailed(input);
  return collectSongBlocks(nodes).map((block) => extractSong(block, encoding));
}
