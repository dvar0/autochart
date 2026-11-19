// The vocal language model's tokenizer: Qwen2's byte-level BPE (NFC, the
// GPT-4-style split, bytes mapped to printable characters, ranked merges)
// with its added tokens matched whole before the split, as the Hugging Face
// fast tokenizer does. Built from the model folder's vocab.json, merges.txt
// and added_tokens.json. Free of Node APIs: shared with the browser engine.

// The pre-tokenizer's split. "(?i:'s|'t|...)" is spelled out so engines
// without inline flags read it the same.
const SPLIT = /'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD]|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu;

// GPT-2's byte <-> printable character table.
function byteTables() {
  const bs = [];
  for (let b = 33; b <= 126; b += 1) bs.push(b);
  for (let b = 161; b <= 172; b += 1) bs.push(b);
  for (let b = 174; b <= 255; b += 1) bs.push(b);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b += 1) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n += 1;
    }
  }
  const toChar = new Array(256);
  const toByte = new Map();
  bs.forEach((b, i) => {
    const c = String.fromCodePoint(cs[i]);
    toChar[b] = c;
    toByte.set(c, b);
  });
  return { toChar, toByte };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// vocab: { token: id }; merges: merges.txt's text; added: { token: id }.
export function createTokenizer({ vocab, merges, added }) {
  const { toChar, toByte } = byteTables();
  const encoder = new Map(Object.entries(vocab).map(([k, v]) => [k, Number(v)]));
  const decoder = new Map();
  for (const [k, v] of encoder) decoder.set(v, k);
  const addedIds = new Map(Object.entries(added).map(([k, v]) => [k, Number(v)]));
  const addedText = new Map();
  for (const [k, v] of addedIds) addedText.set(v, k);
  const ranks = new Map();
  let rank = 0;
  for (const line of merges.split("\n")) {
    if (!line || line.startsWith("#version")) continue;
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    ranks.set(`${line.slice(0, space)} ${line.slice(space + 1)}`, rank);
    rank += 1;
  }
  // Longest added token first, so one that contains another wins.
  const addedPattern = new RegExp(
    [...addedIds.keys()].sort((a, b) => b.length - a.length).map(escapeRegex).join("|"),
    "g",
  );
  const cache = new Map();
  const utf8 = new TextEncoder();

  function bpe(word) {
    const hit = cache.get(word);
    if (hit) return hit;
    let parts = Array.from(word);
    while (parts.length > 1) {
      let best = -1;
      let bestRank = Infinity;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const r = ranks.get(`${parts[i]} ${parts[i + 1]}`);
        if (r !== undefined && r < bestRank) {
          bestRank = r;
          best = i;
        }
      }
      if (best < 0) break;
      const a = parts[best];
      const b = parts[best + 1];
      const next = [];
      for (let i = 0; i < parts.length; i += 1) {
        if (i < parts.length - 1 && parts[i] === a && parts[i + 1] === b) {
          next.push(a + b);
          i += 1;
        } else {
          next.push(parts[i]);
        }
      }
      parts = next;
    }
    const ids = parts.map((p) => {
      const id = encoder.get(p);
      if (id === undefined) throw new Error(`tokenizer: no id for ${JSON.stringify(p)}`);
      return id;
    });
    if (cache.size < 50000) cache.set(word, ids);
    return ids;
  }

  function encodeText(text, out) {
    if (!text) return;
    for (const match of text.normalize("NFC").matchAll(SPLIT)) {
      let mapped = "";
      for (const b of utf8.encode(match[0])) mapped += toChar[b];
      for (const id of bpe(mapped)) out.push(id);
    }
  }

  // Text -> ids; added tokens in the text are their own ids.
  function encode(text) {
    const out = [];
    let last = 0;
    addedPattern.lastIndex = 0;
    for (const match of String(text).matchAll(addedPattern)) {
      encodeText(text.slice(last, match.index), out);
      out.push(addedIds.get(match[0]));
      last = match.index + match[0].length;
    }
    encodeText(text.slice(last), out);
    return out;
  }

  // Ids -> text; broken UTF-8 (a cut multi-byte character) reads as U+FFFD.
  function decode(ids) {
    let text = "";
    let bytes = [];
    const flush = () => {
      if (bytes.length) text += new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
      bytes = [];
    };
    for (const id of ids) {
      const special = addedText.get(id);
      if (special !== undefined) {
        flush();
        text += special;
        continue;
      }
      const token = decoder.get(id);
      if (token === undefined) continue;
      for (const c of token) {
        const b = toByte.get(c);
        if (b !== undefined) bytes.push(b);
      }
    }
    flush();
    return text;
  }

  function tokenId(token) {
    return addedIds.get(token) ?? encoder.get(token);
  }

  return { encode, decode, tokenId };
}
