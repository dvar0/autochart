// Checks what the Worker accepts: node cloudflare/usage-counts/test.mjs
import assert from "node:assert/strict";
import worker, { countFields, feedbackFields, deleteOldFeedback } from "./worker.js";

// The browser version: app is implied by older rows' absence, but new rows
// say "web".
assert.deepEqual(
  countFields({ event: "generate_finished", app: "web", browser: "chrome", device: "desktop", version: "0.3.0", os: "linux", model: "fretformer.v3-onnx", difficulty: "expert", part: "guitar", engine: "webgpu", minutes: "2-5", length: "3-5" }),
  { app: "web", browser: "chrome", device: "desktop", difficulty: "expert", engine: "webgpu", length: "3-5", minutes: "2-5", model: "fretformer.v3-onnx", os: "linux", part: "guitar", version: "0.3.0" },
);
// Desktop counts: app, OS and chip, and no browser or device.
assert.deepEqual(
  countFields({ event: "generate_started", app: "desktop", version: "0.3.0", os: "linux", arch: "x64", model: "fretformer.v3-onnx", difficulty: "expert", part: "drums" }),
  { app: "desktop", arch: "x64", difficulty: "expert", model: "fretformer.v3-onnx", os: "linux", part: "drums", version: "0.3.0" },
);
// A failed decode carries the file's kind, and failures carry the step.
assert.deepEqual(
  countFields({ event: "generate_failed", app: "web", browser: "chrome", device: "desktop", version: "0.3.0", os: "linux", model: "fretformer.v2-onnx", difficulty: "expert", part: "guitar", stage: "prepare", reason: "decode_failed", format: "mp4" }),
  { app: "web", browser: "chrome", device: "desktop", difficulty: "expert", format: "mp4", model: "fretformer.v2-onnx", os: "linux", part: "guitar", reason: "decode_failed", stage: "prepare", version: "0.3.0" },
);
// An Inpaint names its part and difficulty.
assert.deepEqual(
  countFields({ event: "inpaint_finished", app: "web", browser: "chrome", device: "desktop", version: "0.3.0", os: "mac", model: "fretformer.v2-inpaint-onnx", part: "bass", difficulty: "hard", engine: "cpu", minutes: "2-5" }),
  { app: "web", browser: "chrome", device: "desktop", difficulty: "hard", engine: "cpu", minutes: "2-5", model: "fretformer.v2-inpaint-onnx", os: "mac", part: "bass", version: "0.3.0" },
);
// A run cut short says how, and what it was running on, once known.
assert.deepEqual(
  countFields({ event: "run_interrupted", app: "web", browser: "chrome", device: "mobile", version: "0.3.0", kind: "inpaint", model: "fretformer.v2-onnx", part: "guitar", stage: "demucs", engine: "webgpu", length: "3-5", how: "stopped" }),
  { app: "web", browser: "chrome", device: "mobile", engine: "webgpu", how: "stopped", kind: "inpaint", length: "3-5", model: "fretformer.v2-onnx", part: "guitar", stage: "demucs", version: "0.3.0" },
);
// An export says which parts went out; the parts are one sorted word.
assert.deepEqual(
  countFields({ event: "exported", app: "web", browser: "firefox", version: "0.3.0", os: "windows", format: "sng", parts: "bass+drums+guitar+vocals" }),
  { app: "web", browser: "firefox", format: "sng", os: "windows", parts: "bass+drums+guitar+vocals", version: "0.3.0" },
);
// Each exported slot says where its take came from; vocals count once, for
// every difficulty.
assert.deepEqual(
  countFields({ event: "take_exported", app: "web", browser: "chrome", version: "0.3.0", os: "linux", part: "vocals", difficulty: "all", source: "lyrics", model: "none" }),
  { app: "web", browser: "chrome", difficulty: "all", model: "none", os: "linux", part: "vocals", source: "lyrics", version: "0.3.0" },
);
// An edit session says how much was changed and what was edited.
assert.deepEqual(
  countFields({ event: "edit_saved", app: "desktop", version: "0.3.0", os: "mac", arch: "arm64", part: "guitar", difficulty: "expert", changes: "11-50", source: "inpainted", model: "fretformer.v2-onnx" }),
  { app: "desktop", arch: "arm64", changes: "11-50", difficulty: "expert", model: "fretformer.v2-onnx", os: "mac", part: "guitar", source: "inpainted", version: "0.3.0" },
);
// Lyrics: what kind of vocals run, the language, and where the words came from.
assert.deepEqual(
  countFields({ event: "vocals_lyrics", app: "desktop", version: "0.3.0", os: "windows", arch: "x64", kind: "timed", language: "ja", lyrics: "lrc" }),
  { app: "desktop", arch: "x64", kind: "timed", language: "ja", lyrics: "lrc", os: "windows", version: "0.3.0" },
);
// A day open (browser) or a day used (desktop) carries only the common fields.
assert.deepEqual(countFields({ event: "active", browser: "edge", device: "desktop", version: "0.3.0", os: "windows" }), { browser: "edge", device: "desktop", os: "windows", version: "0.3.0" });
assert.deepEqual(countFields({ event: "active", app: "desktop", version: "0.3.0", os: "linux", arch: "arm64" }), { app: "desktop", arch: "arm64", os: "linux", version: "0.3.0" });
// Fields the event doesn't list are dropped, not stored.
assert.deepEqual(countFields({ event: "exported", app: "web", format: "sng", title: "some song", browser: "firefox" }), { app: "web", browser: "firefox", format: "sng" });
// Unknown events and odd values are refused.
assert.equal(countFields({ event: "song_title", browser: "chrome" }), null);
assert.equal(countFields({ event: "exported", format: "My Song.sng" }), null);
assert.equal(countFields({ event: "take_exported", part: "guitar", difficulty: "expert", source: "edited", model: "not allowed ", browser: "chrome" }), null);
assert.equal(countFields({ event: "exported", format: 3 }), null);
assert.equal(countFields(null), null);
// Inherited names aren't events.
for (const event of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.equal(countFields({ event, browser: "chrome" }), null);

// ----- POST /api/feedback -----

// A fake D1 that records what would be written.
function fakeDb() {
  const writes = [];
  return {
    writes,
    prepare(sql) {
      return {
        bind(...args) {
          return { run: async () => { writes.push({ sql, args }); return {}; } };
        },
      };
    },
  };
}
const postFeedback = (body, raw = null, env = { DB: fakeDb() }) => worker.fetch(
  new Request("https://app.autochart.org/api/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ?? JSON.stringify(body),
  }),
  env,
  { waitUntil() {} },
).then(async (res) => ({ res, env }));

// A valid message is stored: 204, one row, only the body's fields.
{
  const env = { DB: fakeDb() };
  const res = await worker.fetch(
    new Request("https://app.autochart.org/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "test-agent", "cf-ipcountry": "ZZ" },
      body: JSON.stringify({ kind: "problem", text: "  The export button is grey  ", contact: "@someone-discord", version: "0.3.0", os: "linux", client: "desktop", lang: "en" }),
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(res.status, 204);
  assert.equal(env.DB.writes.length, 1);
  const { sql, args } = env.DB.writes[0];
  assert.match(sql, /INSERT INTO feedback/);
  // id, created, kind, text, contact, version, os, client, lang — nothing else.
  assert.equal(args.length, 9);
  assert.equal(args[2], "problem");
  assert.equal(args[3], "The export button is grey"); // trimmed
  assert.equal(args[4], "@someone-discord");
  assert.equal(args[5], "0.3.0");
  assert.equal(args[6], "linux");
  assert.equal(args[7], "desktop");
  assert.equal(args[8], "en");
  assert.match(args[1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/); // UTC to the minute
  // Nothing about the request besides the body was stored: no header value,
  // no IP-ish field anywhere in the write.
  const stored = JSON.stringify({ sql, args });
  assert.ok(!stored.includes("test-agent") && !stored.includes("ZZ") && !stored.includes("user-agent"));
}

// Optional fields may be left out; they store as empty.
{
  const env = { DB: fakeDb() };
  const { res } = await postFeedback({ kind: "idea", text: "More cowbell", client: "web" }, null, env);
  assert.equal(res.status, 204);
  assert.deepEqual(env.DB.writes[0].args.slice(2), ["idea", "More cowbell", "", "", "", "web", ""]);
}

// 4,000 characters of Japanese (three bytes each in UTF-8) still fit.
{
  const env = { DB: fakeDb() };
  const { res } = await postFeedback({ kind: "idea", text: "曲".repeat(4000), client: "desktop" }, null, env);
  assert.equal(res.status, 204);
  assert.equal(env.DB.writes.length, 1);
}

// Each invalid body is a 400 and stores nothing.
const invalidBodies = [
  { kind: "spam", text: "hi", client: "web" },                       // unknown kind
  { kind: "idea", text: "", client: "web" },                          // empty text
  { kind: "idea", text: "   ", client: "web" },                        // whitespace-only text
  { kind: "idea", text: "x".repeat(4001), client: "web" },             // text too long
  { kind: "idea", text: 42, client: "web" },                          // text not a string
  { kind: "idea", text: "hi" },                                        // no client
  { kind: "idea", text: "hi", client: "mobile" },                      // unknown client
  { kind: "idea", text: "hi", client: "web", contact: "x".repeat(201) }, // contact too long
  { kind: "idea", text: "hi", client: "web", contact: "bad\u0007name" }, // control character
  { kind: "idea", text: "hi", client: "web", contact: 7 },             // contact not a string
  { kind: "idea", text: "hi", client: "web", version: "not allowed " }, // bad version value
  { kind: "idea", text: "hi", client: "web", os: "linux\n" },          // bad os value
  { kind: "idea", text: "hi", client: "web", lang: "pt-BR" },          // uppercase fails FIELD_VALUE
  ["idea", "hi"],                                                      // body not an object
  null,
];
for (const body of invalidBodies) {
  const env = { DB: fakeDb() };
  const { res } = await postFeedback(body, null, env);
  assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)?.slice(0, 60)}`);
  assert.equal(env.DB.writes.length, 0);
}
assert.equal((await postFeedback(null, "not json {")).res.status, 400);
assert.equal((await postFeedback(null, "")).res.status, 400);

// Too large is a 413, not stored.
{
  const env = { DB: fakeDb() };
  const big = JSON.stringify({ kind: "other", text: "x".repeat(25 * 1024), client: "web" });
  const res = await worker.fetch(
    new Request("https://app.autochart.org/api/feedback", { method: "POST", body: big }),
    env,
    { waitUntil() {} },
  );
  assert.equal(res.status, 413);
  assert.equal(env.DB.writes.length, 0);
  // The content-length header alone is enough to refuse it.
  const res2 = await worker.fetch(
    new Request("https://app.autochart.org/api/feedback", {
      method: "POST",
      headers: { "content-length": String(25 * 1024) },
      body: "{}",
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(res2.status, 413);
}

// The pure validator agrees with the route.
assert.deepEqual(
  feedbackFields({ kind: "other", text: " hi ", contact: " @discord ", version: "0.3.0", os: "mac", client: "web", lang: "pt-br" }),
  { kind: "other", text: "hi", client: "web", contact: "@discord", version: "0.3.0", os: "mac", lang: "pt-br" },
);
assert.equal(feedbackFields({ kind: "idea", text: "hi", client: "web", version: "0.3.0-beta.1" })?.version, "0.3.0-beta.1");
assert.equal(feedbackFields({ kind: "idea", text: "hi", client: "web", extra: "dropped" }).extra, undefined);

// The daily cron deletes feedback older than 365 days.
{
  const env = { DB: fakeDb() };
  let pending = null;
  await worker.scheduled({}, env, { waitUntil(p) { pending = p; } });
  await pending;
  assert.equal(env.DB.writes.length, 1);
  const { sql, args } = env.DB.writes[0];
  assert.match(sql, /DELETE FROM feedback WHERE created < \?1/);
  assert.match(args[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
  const cutoff = Date.parse(args[0]);
  const days = (Date.now() - cutoff) / 86400e3;
  assert.ok(days > 364 && days < 366, `cutoff ${days} days ago`);
  // deleteOldFeedback takes the clock it's given.
  const env2 = { DB: fakeDb() };
  await deleteOldFeedback(env2, new Date("2026-11-02T12:00:00Z"));
  assert.equal(env2.DB.writes[0].args[0], "2025-11-02T12:00Z");
}

console.log("usage counts worker: passed");
