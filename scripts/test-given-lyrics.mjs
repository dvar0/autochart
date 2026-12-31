// Checks for "Prevent lyric changes" (engine/lib/onnx/givenLyrics.mjs): the pasted
// words go back on the notes the vocals model wrote, and the notes keep their
// times, lengths and pitches.
//
//   node scripts/test-given-lyrics.mjs

import assert from "node:assert/strict";
import { cutLike, givenWords, keepGivenWords } from "../engine/lib/onnx/givenLyrics.mjs";
import { piecesToLyrics } from "../engine/lib/onnx/vocalLm.mjs";
import { effectiveTranscriberGeneration, normalizeTranscriberSettings } from "../engine/lib/transcriberSettings.mjs";
import { withLyrics } from "../src/services/runInput.js";

// "Prac-ti-car no" -> the model's notes; "+" is a slide, "word#" a talky, "a=-b" a-b,
// "do_es" two words on one note.
function take(text) {
  const grid = [];
  const pieces = [];
  let joined = false;
  text.split(" ").forEach((token, i) => {
    token.split("-").forEach((part, k, all) => {
      const kind = part === "+" ? "slide" : part.endsWith("#") ? "talky" : "sung";
      grid.push([grid.length * 12, 10, 60 + (grid.length % 5), kind, i === 0 && k === 0]);
      pieces.push(kind === "slide" ? null : `${joined || k ? "" : " "}${part.replace("#", "").replace("=", "-").replaceAll("_", " ")}`);
      joined = k < all.length - 1;
    });
    joined = false;
  });
  return { grid, pieces };
}
function keep(text, ...lines) {
  const before = take(text);
  const copy = structuredClone(before);
  const after = keepGivenWords({ ...before, lines });
  assert.deepEqual(before, copy, "the take given isn't changed");
  const spot = (n) => n.slice(0, 3).join();
  const spots = new Set(before.grid.map(spot));
  assert.ok(after.grid.every((n) => spots.has(spot(n))), "times, lengths and pitches stay");
  assert.equal(after.pieces.length, after.grid.length);
  if (!after.removed) assert.equal(after.grid.length, before.grid.length, "only stray words lose their notes");
  return { ...after, text: piecesToLyrics(after.pieces, after.grid.map((n) => n[3])).join(" ") };
}

// ---- misspelled words ----
assert.equal(keep("es i-gal i-gual", "Es igual, igual").text, "Es i- gual, i- gual");
assert.equal(keep("Pra-ti-car no te ha-ce", "Practicar", "No te hace").text, "Prac- ti- car No te ha- ce");
assert.equal(keep("Con ca-da so-ni Al-ta", "Con cada sonido", "Alta").text, "Con ca- da so- nido Al- ta");
assert.equal(keep("el sue-ño ste-re-dio", "el sueño stereo").text, "el sue- ño ste- re- o");
assert.equal(keep("a ve-ces se-guo-ro O-tras", "a veces, seguro", "Otras").text, "a ve- ces, se- gu- ro O- tras");
assert.equal(keep("me-mor-ria me-mo-ri-ia", "Memoria, memoria").text, "Me- mor- ia, me- mo- ri- a");
// ---- accents, case and punctuation as pasted ----
assert.equal(keep("por que el sep-ti-mo di-a", "¿Por qué el séptimo día?").text, "¿Por qué el sép- ti- mo dí- a?");
assert.equal(keep("se-n\u0303or", "señor").text, "se- ñor", "a decomposed accent is the same letter");
// ---- held notes and spoken words ----
assert.equal(keep("i-+-gal +", "igual").text, "i- + gual +");
assert.equal(keep("ho-la# mun-do", "hola mundos").text, "ho- la# mun- dos");
// ---- hyphenated words ----
assert.equal(keep("un big=-bang y", "un big-bang y").text, "un big= bang y");

// ---- other words in a line's place ----
const line = keep("in-cier-to ven-go a des-cu-brir por que cre-ce", "incierto", "Quiero descubrir", "por qué crece", "Vengo a descubrir");
assert.equal(line.text, "in- cier- to Quie- ro + des- cu- brir por qué cre- ce", "the line's own words, the spare note held");
assert.equal(line.grid[5][3], "slide");
// Several pasted words the model wrote as one, or on one note.
assert.equal(keep("oh no-more now", "oh no more now").text, "oh no more now");
assert.match(keep("Cuan-do_es-te de-seo", "Cuando este deseo").text, /^Cuan\S* .*de- seo$/);

// ---- stray words inside a line ----
const stray = keep("En es-+ es-te tiem-po", "En este tiempo");
assert.equal(stray.text, "En es- te tiem- po");
assert.deepEqual([stray.removed, stray.grid.length], [1, 5], "its slide goes with it");
assert.equal(keep("En oh yeah es-te tiem-po", "En este tiempo").removed, 2);
assert.equal(keep("En oh yeah oh es-te tiem-po", "En este tiempo").removed, 0, "a longer run is something sung");
assert.equal(keep("No des-can-sa-ré oh En es-te", "No descansaré", "En este").removed, 0, "between lines it stays");
const phrased = take("En es es-te");
phrased.grid[1][4] = true;
const after = keepGivenWords({ ...phrased, lines: ["En este"] });
assert.deepEqual(after.grid.map((n) => n[4]), [true, true, false], "the phrase starts with the next word");

// ---- words that aren't in the lyrics stay ----
assert.equal(keep("yeah oh la-la hey", "something else entirely different").text, "yeah oh la- la hey");
const again = keep("we sing the me-lo-dy we sing the me-la-dy", "We sing the melody");
assert.equal(again.text.match(/me- lo- dy/g).length, 2, "a line sung once more is spelled as in the lyrics");
assert.equal(keep("la", "").text, "la", "no lyrics, no change");
assert.equal(keepGivenWords({ grid: [], pieces: [], lines: ["hola"] }).missing, 1);
// Nothing sung is lost to a shorter word.
assert.equal(keep("oh a-na-ta-die oh", "oh ana oh").text, "oh a- na- ta- die oh");
const same = keep("Es i-gual,", "Es igual,");
assert.deepEqual([same.changed, same.missing], [0, 0]);

assert.deepEqual(givenWords(["¿Por qué? -", "a^ b# …", "well-known"]), ["¿Por", "qué?", "a", "b", "well-known"]);
assert.deepEqual(cutLike("gual", ["gal"]), ["gual"]);
assert.equal(cutLike("a", ["a", "b"]), null);

// ---- a long song stays quick ----
const words = Array.from({ length: 1500 }, (_, i) => `pa${(i * 7919 % 400).toString(36)}la`);
const t0 = performance.now();
keep(words.join(" "), words.join(" "));
assert.ok(performance.now() - t0 < 5000, "1500 words within seconds");

// ---- the setting's way to the engine ----
const generator = { capabilities: { lyrics: true } };
const run = (lyrics) => withLyrics({ generation: { controls: {}, resolved: {} } }, generator, lyrics).generation;
assert.equal(run({ text: "hola", exact: true }).resolved.lyricsExact, true);
assert.ok(!("lyricsExact" in run({ text: "hola", exact: false }).resolved));
assert.ok(!("lyricsExact" in run({ text: "", exact: true }).resolved), "nothing to keep without lyrics");
const settings = normalizeTranscriberSettings({ generation: run({ text: "hola", exact: true }) }, null);
assert.equal(settings.lyricsExact, true);
assert.equal(normalizeTranscriberSettings({ generation: run({ text: "hola" }) }, null).lyricsExact, false, "off unless asked for");
assert.equal(effectiveTranscriberGeneration({ generation: run({ text: "hola", exact: true }) }, settings).resolved.lyricsExact, true, "the take remembers it");

console.log("Prevent lyric changes: ok");
