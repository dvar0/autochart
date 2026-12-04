// Adds up the browser version's usage counts (src/web/usageCounts.js) and
// serves the totals the hub site shows, and stores the in-app feedback the
// apps send (Help and feedback → Send feedback).
//
//   POST /api/count     one count: { event, browser, device, version, ...fields }
//   GET  /api/totals    how many charts the browser version has made, cached for an hour
//   POST /api/feedback  one message: { kind, text, contact?, version?, os?, client, lang? }
//
// Each count only adds 1 to a per-day total for its exact fields; single
// events, times of day, IP addresses and request headers are never stored.
// Events and fields not in shared/usageEvents.js are dropped. A feedback row
// keeps only the fields the sender chose — never the IP address or any
// request header — and is deleted after a year (the daily cron).

import { COMMON_FIELDS, FIELD_VALUE, USAGE_EVENTS } from "../../shared/usageEvents.js";

const MAX_BODY = 1024;
const TOTALS_SECONDS = 3600;

// 4,000 characters of text can be up to 16 KB in UTF-8, plus the other fields.
const MAX_FEEDBACK_BODY = 24 * 1024;
const FEEDBACK_KINDS = Object.freeze(["idea", "problem", "other"]);
const FEEDBACK_CLIENTS = Object.freeze(["desktop", "web"]);
const MAX_FEEDBACK_TEXT = 4000;
const MAX_FEEDBACK_CONTACT = 200;
// A reply contact is free text (an email or a Discord name): any printable
// characters, no control characters.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const RETENTION_DAYS = 365;

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/count" && request.method === "POST") return addCount(request, env);
    if (pathname === "/api/totals" && request.method === "GET") return totals(request, env, ctx);
    if (pathname === "/api/feedback" && request.method === "POST") return addFeedback(request, env);
    return new Response("Not found", { status: 404 });
  },

  // Daily cron: feedback older than a year goes away.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(deleteOldFeedback(env));
  },
};

// The count's fields, checked and in a fixed order, or null when it isn't
// one we take.
export function countFields(body) {
  // Own events only: "constructor" or "toString" isn't one.
  const event = body?.event;
  if (typeof event !== "string" || !Object.hasOwn(USAGE_EVENTS, event)) return null;
  const allowed = USAGE_EVENTS[event];
  const fields = {};
  for (const key of [...COMMON_FIELDS, ...allowed].sort()) {
    const value = body[key];
    if (value == null || value === "") continue;
    if (typeof value !== "string" || !FIELD_VALUE.test(value)) return null;
    fields[key] = value;
  }
  return fields;
}

async function addCount(request, env) {
  // Always the same answer, so a sender can't tell what was kept.
  const done = new Response(null, { status: 204 });
  const text = await request.text().catch(() => "");
  if (!text || text.length > MAX_BODY) return done;
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    return done;
  }
  const fields = countFields(body);
  if (!fields) return done;
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO counts (day, event, fields, n) VALUES (?1, ?2, ?3, 1)
     ON CONFLICT (day, event, fields) DO UPDATE SET n = n + 1`,
  ).bind(day, body.event, JSON.stringify(fields)).run();
  return done;
}

// The feedback row's fields, checked, or null when the body isn't valid.
// Short plain values (version, os, lang) use the same FIELD_VALUE shape as
// the counts; the contact is free text within its length limit.
export function feedbackFields(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const kind = body.kind;
  if (typeof kind !== "string" || !FEEDBACK_KINDS.includes(kind)) return null;
  const client = body.client;
  if (typeof client !== "string" || !FEEDBACK_CLIENTS.includes(client)) return null;
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_FEEDBACK_TEXT) return null;
  const fields = { kind, text, client, contact: "", version: "", os: "", lang: "" };
  for (const key of ["contact", "version", "os", "lang"]) {
    const value = body[key];
    if (value == null || value === "") continue;
    if (typeof value !== "string") return null;
    if (key === "contact") {
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > MAX_FEEDBACK_CONTACT || CONTROL_CHARS.test(trimmed)) return null;
      fields.contact = trimmed;
    } else if (FIELD_VALUE.test(value)) {
      fields[key] = value;
    } else {
      return null;
    }
  }
  return fields;
}

async function addFeedback(request, env) {
  // The app needs to know whether its message landed, so this answers with
  // the real status instead of a blanket 204.
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_FEEDBACK_BODY) return new Response("Too large", { status: 413 });
  const text = await request.text().catch(() => "");
  if (text.length > MAX_FEEDBACK_BODY) return new Response("Too large", { status: 413 });
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const fields = feedbackFields(body);
  if (!fields) return new Response("Bad request", { status: 400 });
  // UTC to the minute is enough; only the body's fields are stored.
  const created = new Date().toISOString().slice(0, 16) + "Z";
  await env.DB.prepare(
    `INSERT INTO feedback (id, created, kind, text, contact, version, os, client, lang)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(
    crypto.randomUUID(), created, fields.kind, fields.text, fields.contact,
    fields.version, fields.os, fields.client, fields.lang,
  ).run();
  return new Response(null, { status: 204 });
}

// Deletes feedback older than RETENTION_DAYS. Runs from the daily cron.
export async function deleteOldFeedback(env, now = new Date()) {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86400e3).toISOString().slice(0, 16) + "Z";
  await env.DB.prepare(`DELETE FROM feedback WHERE created < ?1`).bind(cutoff).run();
}

async function totals(request, env, ctx) {
  const cache = caches.default;
  const key = new Request(new URL("/api/totals", request.url).href);
  const cached = await cache.match(key);
  if (cached) return cached;

  const row = await env.DB.prepare(
    `SELECT SUM(n) AS n FROM counts WHERE event = 'generate_finished'`,
  ).first();
  const response = Response.json(
    { charts: row?.n || 0, updatedAt: new Date().toISOString() },
    { headers: { "Cache-Control": `public, max-age=${TOTALS_SECONDS}` } },
  );
  ctx.waitUntil(cache.put(key, response.clone()));
  return response;
}
