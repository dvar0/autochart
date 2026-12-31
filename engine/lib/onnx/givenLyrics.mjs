// "Prevent lyric changes": the vocals model reads the pasted lyrics but writes the
// words again as it hears them, so some come back misspelled ("igal" for
// "igual"). This puts the pasted words back on the notes it wrote. Times,
// lengths and pitches stay; only the text changes, except that a sung note
// left without a syllable holds the one before it, and a stray word inside a
// pasted line goes with its notes ("en es este" for "en este").
// Free of Node APIs: shared with the browser engine.

// Signs Rock Band lyrics give a meaning to: not part of a word.
const RB_SYMBOLS = /[+#^*%/$§_=<>|\\~`]/g;
// A pair of words this alike is the same word, misspelled.
const SAME_WORD = 0.5;
// A pasted word this much shorter than the written one would lose letters
// that were sung: the written word stays.
const SHORTEST = 0.75;
// The longest stretch of other words the lyrics replace.
const MAX_STRETCH = 8;
// The most words in a row that count as stray inside a line. More is taken
// for something sung that wasn't pasted.
const MAX_STRAY = 2;

const VOWELS = "aeiouy";
// Consonants that start a syllable together.
const ONSETS = /^(?:[bcdfgkpt][lr]|ch|sh|th|ph|wh|ts|ll|rr|qu|gu)$/;
const isLetter = (c) => /[\p{L}\p{N}]/u.test(c);
// One plain character per character of a word, so places in one match the other.
const plainChars = (word) => [...word].map((c) => {
  const p = c.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return p === "’" ? "'" : p[0] || c;
});
const keyOf = (word) => plainChars(word).filter(isLetter).join("");

// The lyrics' words in order, as pasted.
export function givenWords(lines) {
  const out = [];
  for (const line of lines || []) {
    for (const token of String(line).normalize("NFC").split(/\s+/)) {
      const word = token.replace(RB_SYMBOLS, "").replace(/^[-‐-―]+|[-‐-―]+$/g, "");
      if (keyOf(word)) out.push(word);
    }
  }
  return out;
}

// How alike two keys are: 1 less the share of letters to change.
function likeness(a, b) {
  if (a === b) return 1;
  const longest = Math.max(a.length, b.length);
  if (!longest) return 1;
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return 1 - row[b.length] / longest;
}

// `word` cut where `parts` (the same word as the model wrote it, in
// syllables) are cut, or null when there aren't letters for every part.
export function cutLike(word, parts) {
  if (parts.length === 1) return [word];
  const a = [];
  const starts = [];
  for (const part of parts) {
    starts.push(a.length);
    a.push(...plainChars(part));
  }
  const chars = [...word];
  const b = plainChars(word);
  // Longest common letters, from the end, then read off forwards.
  const n = a.length;
  const m = b.length;
  const best = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      best[i][j] = a[i] === b[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
    }
  }
  const at = new Array(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j] && best[i][j] === best[i + 1][j + 1] + 1) at[i++] = j++;
    else if (best[i + 1][j] >= best[i][j + 1]) i += 1;
    else j += 1;
  }
  const cuts = [0];
  for (let p = 1; p < parts.length; p += 1) {
    const from = starts[p];
    let cut = at[from];
    if (cut < 0) {
      // Its first letter changed: right after the last letter kept before it.
      let k = from - 1;
      while (k >= 0 && at[k] < 0) k -= 1;
      cut = k < 0 ? from : at[k] + (from - k);
    }
    cuts.push(cut);
  }
  cuts.push(m);
  // Every part keeps a letter.
  const out = [];
  for (let p = 0; p < parts.length; p += 1) {
    const piece = chars.slice(cuts[p], cuts[p + 1]).join("");
    if (!piece || !isLetter([...piece].find(isLetter) || "")) return null;
    out.push(piece);
  }
  return out;
}

// Several pasted words the model wrote as one ("nomore"), on its notes: the
// parts, each word's first one marked with a space, or null when the words
// don't start where its syllables do.
function cutWords(words, parts) {
  const cut = cutLike(words.join(""), parts);
  if (!cut) return null;
  const starts = new Set();
  let at = 0;
  for (const word of words) {
    starts.add(at);
    at += [...word].length;
  }
  at = 0;
  let found = 0;
  const out = cut.map((part) => {
    const first = starts.has(at);
    if (first) found += 1;
    at += [...part].length;
    return (first ? " " : "") + part;
  });
  return found === words.length ? out : null;
}

// A word the model didn't write, in rough syllables: one per vowel group.
function roughSyllables(word) {
  const chars = [...word];
  const plain = plainChars(word);
  const groups = [];
  plain.forEach((c, i) => {
    if (!VOWELS.includes(c)) return;
    const last = groups[groups.length - 1];
    if (last && last[1] === i - 1) last[1] = i;
    else groups.push([i, i]);
  });
  const cuts = [0];
  for (let g = 1; g < groups.length; g += 1) {
    const vowel = groups[g][0];
    const together = ONSETS.test(plain.slice(vowel - 2, vowel).join("")) ? 2 : 1;
    cuts.push(Math.max(groups[g - 1][1] + 1, vowel - together));
  }
  cuts.push(chars.length);
  return cuts.slice(1).map((end, i) => chars.slice(cuts[i], end).join(""));
}

// Syllables on n notes: the last ones share a note when there are more.
function fitSyllables(syllables, n) {
  if (syllables.length <= n) return syllables;
  return [...syllables.slice(0, n - 1), syllables.slice(n - 1).join("")];
}

// The written words matched to the pasted ones, in order: [[w, g]] pairs.
function matchWords(written, given) {
  const n = written.length;
  const m = given.length;
  const cache = new Map();
  const like = (i, j) => {
    const a = written[i].key;
    const b = given[j].key;
    if (a === b) return 1;
    const key = `${a} ${b}`;
    let value = cache.get(key);
    if (value === undefined) cache.set(key, value = likeness(a, b));
    return value;
  };
  const score = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  const gain = (i, j) => {
    if (written[i].several) return -1;
    const s = like(i, j);
    if (s < SAME_WORD) return -1;
    // Words next to each other in both are worth a little more, so a line
    // stays with its own line and not with the same word somewhere else.
    const joined = i + 1 < n && j + 1 < m && like(i + 1, j + 1) >= SAME_WORD ? 0.2 : 0;
    return s - 0.3 + joined;
  };
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const skip = Math.max(score[i + 1][j], score[i][j + 1]);
      const g = gain(i, j);
      score[i][j] = g > 0 ? Math.max(skip, g + score[i + 1][j + 1]) : skip;
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    const g = gain(i, j);
    if (g > 0 && Math.abs(score[i][j] - (g + score[i + 1][j + 1])) < 1e-3) pairs.push([i++, j++]);
    else if (score[i + 1][j] >= score[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

// pieces: each note's text as the model wrote it (" i", "gal"; null on a
// slide). grid: the notes [slot, length, pitch, kind, phrase]. lines: the
// pasted lines. Returns new pieces and grid, how many words changed, how many
// stray ones were removed, and how many pasted words have no notes.
export function keepGivenWords({ grid, pieces, lines }) {
  const given = (lines || []).flatMap((line, l) => givenWords([line]).map((text) => ({ text, key: keyOf(text), line: l })));
  const outPieces = [...pieces];
  const outGrid = grid.map((note) => [...note]);
  const written = [];
  pieces.forEach((piece, i) => {
    if (piece == null || grid[i][3] === "slide" || !piece.trim()) return;
    if (piece.startsWith(" ") || !written.length) written.push({ notes: [], parts: [] });
    const word = written[written.length - 1];
    word.notes.push(i);
    word.parts.push(piece.trim().normalize("NFC"));
  });
  for (const word of written) {
    word.key = keyOf(word.parts.join(""));
    // Two words on one note: nothing pasted says how, so they stay.
    word.several = word.parts.some((part) => /\s/.test(part));
  }
  if (!given.length || !written.length) return { grid: outGrid, pieces: outPieces, changed: 0, removed: 0, missing: given.length };

  const known = new Set(given.map((word) => word.key));
  let changed = 0;
  const put = (notes, parts) => notes.forEach((note, k) => {
    if (k < parts.length) outPieces[note] = (k || parts[k].startsWith(" ") ? "" : " ") + parts[k];
    else {
      outPieces[note] = null;
      outGrid[note][3] = "slide";
      outGrid[note][4] = false;
    }
  });
  // Only a sung note inside a phrase can hold the syllable before it.
  const canHold = (note) => grid[note][3] === "sung" && !grid[note][4];
  const respell = (word, text) => {
    if (word.notes.map((note) => pieces[note].trim()).join("") === text) return true;
    if (keyOf(text).length < word.key.length * SHORTEST) return false;
    let parts = cutLike(text, word.parts);
    // Fewer letters than notes for them: the last notes hold.
    for (let n = word.parts.length - 1; !parts && n > 0; n -= 1) {
      if (!canHold(word.notes[n])) return false;
      parts = cutLike(text, word.parts.slice(0, n));
    }
    if (!parts) return false;
    put(word.notes, parts);
    changed += 1;
    return true;
  };

  const pairs = matchWords(written, given);
  const matched = new Set(pairs.map(([w]) => w));
  const placed = new Set(pairs.map(([, g]) => g));
  const exactAt = new Set(pairs.filter(([w, g]) => written[w].key === given[g].key).map(([w, g]) => `${w}:${g}`));
  for (const [w, g] of pairs) {
    const word = written[w];
    // A word that is in the lyrics too, only not here, changes just between
    // two words that are right.
    if (word.key !== given[g].key && known.has(word.key)
      && !(exactAt.has(`${w - 1}:${g - 1}`) && exactAt.has(`${w + 1}:${g + 1}`))) continue;
    // Written as one word with the pasted ones beside it.
    if (word.key !== given[g].key) {
      let best = likeness(word.key, given[g].key);
      let run = null;
      let first = g;
      let last = g;
      while (first > 0 && first > g - 3 && !placed.has(first - 1)) first -= 1;
      while (last + 1 < given.length && last < g + 3 && !placed.has(last + 1)) last += 1;
      let runFrom = g;
      for (let from = first; from <= g; from += 1) {
        for (let to = g; to <= last; to += 1) {
          if (from === to) continue;
          const words = given.slice(from, to + 1);
          const s = likeness(word.key, words.map((item) => item.key).join(""));
          if (s > best) { best = s; run = words; runFrom = from; }
        }
      }
      const parts = run && cutWords(run.map((item) => item.text), word.parts);
      if (parts) {
        put(word.notes, parts);
        changed += 1;
        run.forEach((_, i) => placed.add(runFrom + i));
        continue;
      }
      if (run) continue;
    }
    respell(word, given[g].text);
  }

  // A short stretch of other words between two matched ones ("vengo a" for
  // "quiero"): the pasted words take its notes when they fit them.
  const bounds = [[-1, -1], ...pairs, [written.length, given.length]];
  for (let k = 1; k < bounds.length; k += 1) {
    const words = written.slice(bounds[k - 1][0] + 1, bounds[k][0]);
    const wanted = given.slice(bounds[k - 1][1] + 1, bounds[k][1]);
    if (!words.length || !wanted.length || words.length > MAX_STRETCH || wanted.length > MAX_STRETCH) continue;
    // Words that are in the lyrics too (a line from another verse) only give
    // way in a small gap between two words that are right.
    if (words.every((word) => known.has(word.key))) {
      const small = words.length <= 3 && wanted.length <= 3;
      if (!small || !exactAt.has(bounds[k - 1].join(":")) || !exactAt.has(bounds[k].join(":"))) continue;
    }
    const notes = words.flatMap((word) => word.notes);
    const syllables = wanted.map((word) => roughSyllables(word.text));
    const total = syllables.reduce((sum, list) => sum + list.length, 0);
    if (notes.length < wanted.length || total > notes.length * 1.5 || notes.length > total * 1.5) continue;
    // Each word gets a note per syllable, the longest ones giving way first.
    const room = syllables.map((list) => list.length);
    let over = total - notes.length;
    while (over > 0) {
      room[room.indexOf(Math.max(...room))] -= 1;
      over -= 1;
    }
    room[room.length - 1] += Math.max(0, notes.length - total);
    let from = 0;
    const plan = wanted.map((word, i) => {
      const own = notes.slice(from, from += room[i]);
      return { own, parts: fitSyllables(syllables[i], own.length) };
    });
    if (plan.some(({ own, parts }) => own.slice(parts.length).some((note) => !canHold(note)))) continue;
    for (const { own, parts } of plan) put(own, parts);
    changed += words.length;
    words.forEach((_, i) => matched.add(bounds[k - 1][0] + 1 + i));
    wanted.forEach((_, i) => placed.add(bounds[k - 1][1] + 1 + i));
  }

  // Stray words: between two right ones that are side by side in a pasted
  // line. Their notes go, with the slides that hold them.
  const gone = new Set();
  let removed = 0;
  for (let k = 1; k < pairs.length; k += 1) {
    const [w0, g0] = pairs[k - 1];
    const [w1, g1] = pairs[k];
    const count = w1 - w0 - 1;
    if (count < 1 || count > MAX_STRAY || g1 !== g0 + 1 || given[g0].line !== given[g1].line) continue;
    if (!exactAt.has(`${w0}:${g0}`) || !exactAt.has(`${w1}:${g1}`)) continue;
    const next = written[w1].notes[0];
    for (let i = written[w0 + 1].notes[0]; i < next; i += 1) {
      gone.add(i);
      // The phrase it started starts with the next word.
      if (outGrid[i][4]) outGrid[next][4] = true;
    }
    for (let w = w0 + 1; w < w1; w += 1) matched.add(w);
    removed += count;
  }

  // The rest (a chorus sung again, an ad-lib) keeps its words, spelled as in
  // the lyrics when one of theirs is close.
  written.forEach((word, w) => {
    if (matched.has(w) || word.several || known.has(word.key) || word.key.length < 5) return;
    // One letter off, two in a long word.
    let near = null;
    let fewest = word.key.length < 8 ? 1.5 : 2.5;
    for (const item of given) {
      const off = (1 - likeness(word.key, item.key)) * Math.max(word.key.length, item.key.length);
      if (off < fewest) { fewest = off; near = item; }
    }
    if (near) respell(word, near.text);
  });
  const stays = (_, i) => !gone.has(i);
  return { grid: outGrid.filter(stays), pieces: outPieces.filter(stays), changed, removed, missing: given.length - placed.size };
}
