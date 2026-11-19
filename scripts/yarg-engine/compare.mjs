#!/usr/bin/env node
// Compares the output of runCs.cjs (reference) with the output of runJs.mjs (port).
//
//   node scripts/yarg-engine/compare.mjs <csOut> <jsOut> [--summary] [--case <id>] [--context N]
//
// <csOut> and <jsOut> are output directories (or single output files). Per case it walks the case/parameters
// blocks, the chart dump (settings, sync track, notes, phrases, ...), the events, the frames and the final state and
// reports the first divergence of each section. Exit code 1 when any case differs.
// --summary prints one line per case: OK, or the first divergence location.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------------------------------------------
// Value helpers

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!(k in b)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

const short = (v, max = 160) => {
  const s = v === undefined ? "<absent>" : JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + "..." : s;
};

// First difference between two parsed values, in the key order of `a` then the keys only in `b`.
// Returns null or { path, kind: "value" | "missing-in-port" | "extra-in-port" | "length", cs, js }.
export function firstDiff(a, b, p = "") {
  if (deepEqual(a, b)) return null;
  const aObj = a !== null && typeof a === "object";
  const bObj = b !== null && typeof b === "object";
  if (!aObj || !bObj || Array.isArray(a) !== Array.isArray(b)) return { path: p, kind: "value", cs: a, js: b };
  if (Array.isArray(a)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const d = firstDiff(a[i], b[i], `${p}[${i}]`);
      if (d) return d;
    }
    return { path: p, kind: "length", cs: a.length, js: b.length };
  }
  for (const k of Object.keys(a)) {
    if (!(k in b)) return { path: p ? `${p}.${k}` : k, kind: "missing-in-port", cs: a[k], js: undefined };
    const d = firstDiff(a[k], b[k], p ? `${p}.${k}` : k);
    if (d) return d;
  }
  for (const k of Object.keys(b)) {
    if (!(k in a)) return { path: p ? `${p}.${k}` : k, kind: "extra-in-port", cs: undefined, js: b[k] };
  }
  return null;
}

const evText = (e) => (e ? `#${e.n} f${e.frame} t=${e.time} ${e.name} ${short(e.args, 100)}` : "<none>");

// ---------------------------------------------------------------------------------------------------------------
// Case comparison

// Returns { ok, divergences: [{ section, where, lines: [...] }] }
export function compareOutputs(cs, js, opts = {}) {
  const ctx = opts.context ?? 3;
  const out = [];
  const add = (section, where, lines) => out.push({ section, where, lines });

  // A case that failed before the engine ran has only { format, case: {id}, error }.
  const csFailed = !cs.final;
  const jsFailed = !js.final;
  if (csFailed || jsFailed) {
    if (csFailed && jsFailed) return { ok: true, divergences: [], note: "both failed to run: " + (cs.error?.message ?? "") };
    add("run", csFailed ? "reference failed, port ran" : "port failed, reference ran", [
      `reference: ${short(cs.error)}`,
      `port: ${short(js.error)}`,
    ]);
    return { ok: false, divergences: out };
  }

  // case + parameters
  for (const sec of ["case", "parameters"]) {
    const d = firstDiff(cs[sec], js[sec], sec);
    if (d) add(sec, d.path, [`${d.kind}: reference ${short(d.cs)} | port ${short(d.js)}`]);
  }

  // chart
  if (cs.chart || js.chart) {
    if (!cs.chart || !js.chart) add("chart", "present on one side only", [`reference ${!!cs.chart} port ${!!js.chart}`]);
    else compareChart(cs.chart, js.chart, add);
  }

  // events
  if (cs.events || js.events) {
    if (!cs.events || !js.events) add("events", "present on one side only", []);
    else compareEvents(cs.events, js.events, add, ctx);
  }

  // frames
  const missingKeys = new Set();
  const finalCs = cs.final;
  const finalJs = js.final;
  const missingEngine = Object.keys(finalCs.engine).filter((k) => !(k in finalJs.engine));
  const missingStats = Object.keys(finalCs.stats).filter((k) => !(k in finalJs.stats));
  const extraEngine = Object.keys(finalJs.engine).filter((k) => !(k in finalCs.engine));
  if (missingEngine.length) add("keys", "engine state", [`missing-in-port (${missingEngine.length}): ${missingEngine.join(", ")}`]);
  if (missingStats.length) add("keys", "stats", [`missing-in-port (${missingStats.length}): ${missingStats.join(", ")}`]);
  if (extraEngine.length) add("keys", "engine state", [`extra-in-port: ${extraEngine.join(", ")}`]);
  for (const k of missingEngine) missingKeys.add("engine." + k);
  for (const k of missingStats) missingKeys.add("stats." + k);

  if (cs.frames || js.frames) {
    if (!cs.frames || !js.frames) add("frames", "present on one side only", []);
    else compareFrames(cs, js, add, missingKeys, ctx);
  }

  // final
  for (const sec of ["stats", "engine"]) {
    const a = {};
    const b = {};
    for (const k of Object.keys(finalCs[sec])) if (!missingKeys.has(`${sec}.${k}`)) a[k] = finalCs[sec][k];
    for (const k of Object.keys(finalJs[sec])) if (!missingKeys.has(`${sec}.${k}`)) b[k] = finalJs[sec][k];
    const d = firstDiff(a, b, `final.${sec}`);
    if (d) add(`final.${sec}`, d.path, [`${d.kind}: reference ${short(d.cs)} | port ${short(d.js)}`]);
  }
  {
    const a = finalCs.notes;
    const b = finalJs.notes;
    const n = Math.min(a.length, b.length);
    let done = false;
    for (let i = 0; i < n && !done; i++) {
      const d = firstDiff(a[i], b[i], "");
      if (d) {
        add("final.notes", `note ${i} (tick ${a[i].tick}) field ${d.path}`, [`${d.kind}: reference ${short(d.cs)} | port ${short(d.js)}`]);
        done = true;
      }
    }
    if (!done && a.length !== b.length) add("final.notes", "count", [`reference ${a.length} port ${b.length}`]);
  }

  // unqueued inputs and error
  const du = firstDiff(cs.unqueuedInputs, js.unqueuedInputs, "unqueuedInputs");
  if (du) add("unqueuedInputs", du.path, [`${du.kind}: reference ${short(du.cs)} | port ${short(du.js)}`]);
  if ((cs.error === null) !== (js.error === null) || (cs.error && cs.error.frame !== js.error.frame)) {
    add("error", "engine exception", [
      `reference: ${cs.error ? `frame ${cs.error.frame} ${cs.error.type}: ${cs.error.message}` : "none"}`,
      `port: ${js.error ? `frame ${js.error.frame} ${js.error.type}: ${js.error.message}` : "none"}`,
    ]);
  }
  return { ok: out.length === 0, divergences: out };
}

function compareChart(a, b, add) {
  let d = firstDiff(a.settings, b.settings, "settings");
  if (d) add("chart.settings", d.path, [`${d.kind}: reference ${short(d.cs)} | port ${short(d.js)}`]);
  d = firstDiff(a.availableDifficulties, b.availableDifficulties, "availableDifficulties");
  if (d) add("chart.availableDifficulties", d.path, [`${d.kind}: reference ${short(d.cs)} | port ${short(d.js)}`]);
  for (const k of Object.keys(a.syncTrack)) {
    if (!(k in b.syncTrack)) { add("chart.syncTrack", k, [`missing-in-port: ${k}`]); continue; }
    const x = a.syncTrack[k];
    const y = b.syncTrack[k];
    if (Array.isArray(x)) {
      const n = Math.min(x.length, y.length);
      let found = false;
      for (let i = 0; i < n; i++) {
        const dd = firstDiff(x[i], y[i], "");
        if (dd) {
          add("chart.syncTrack", `${k}[${i}] (tick ${x[i].tick}) field ${dd.path}`, [`${dd.kind}: reference ${short(dd.cs)} | port ${short(dd.js)}`]);
          found = true;
          break;
        }
      }
      if (!found && x.length !== y.length) add("chart.syncTrack", `${k} count`, [`reference ${x.length} port ${y.length}`]);
    } else if (!deepEqual(x, y)) add("chart.syncTrack", k, [`reference ${short(x)} | port ${short(y)}`]);
  }
  const ta = a.track;
  const tb = b.track;
  for (const k of Object.keys(ta)) {
    if (!(k in tb)) { add("chart.track", k, ["missing-in-port"]); continue; }
    const x = ta[k];
    const y = tb[k];
    if (!Array.isArray(x)) {
      if (!deepEqual(x, y)) add("chart.track", k, [`reference ${short(x)} | port ${short(y)}`]);
      continue;
    }
    const n = Math.min(x.length, y.length);
    let found = false;
    for (let i = 0; i < n; i++) {
      const dd = firstDiff(x[i], y[i], "");
      if (dd) {
        add(`chart.${k}`, `${k.replace(/s$/, "")} ${i} (tick ${x[i].tick}) field ${dd.path}`, [`${dd.kind}: reference ${short(dd.cs)} | port ${short(dd.js)}`]);
        found = true;
        break;
      }
    }
    if (!found && x.length !== y.length) add(`chart.${k}`, "count", [`reference ${x.length} port ${y.length}`]);
  }
}

function compareEvents(a, b, add, ctx) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (!deepEqual(a[i], b[i])) {
      const lines = [`reference: ${evText(a[i])}`, `port:      ${evText(b[i])}`];
      for (let j = Math.max(0, i - ctx); j < i; j++) lines.push(`  before #${j}: ${evText(a[j])}`);
      for (let j = i + 1; j < Math.min(a.length, i + 3); j++) lines.push(`  ref after #${j}: ${evText(a[j])}`);
      for (let j = i + 1; j < Math.min(b.length, i + 3); j++) lines.push(`  port after #${j}: ${evText(b[j])}`);
      add("events", `event #${i} (frame ${a[i].frame}, time ${a[i].time}, ${a[i].name})`, lines);
      return;
    }
  }
  if (a.length !== b.length) {
    const extra = a.length > b.length ? a[n] : b[n];
    add("events", `count: reference ${a.length} port ${b.length}`, [`first ${a.length > b.length ? "reference-only" : "port-only"} event: ${evText(extra)}`]);
  }
}

function compareFrames(cs, js, add, missingKeys, ctx) {
  const fa = cs.frames;
  const fb = js.frames;
  const stE = { cs: new Map(), js: new Map() };
  const stS = { cs: new Map(), js: new Map() };
  const n = Math.min(fa.length, fb.length);
  const apply = (m, delta, prefix) => {
    for (const k of Object.keys(delta)) if (!missingKeys.has(prefix + k)) m.set(k, delta[k]);
  };
  for (let i = 0; i < n; i++) {
    const a = fa[i];
    const b = fb[i];
    const hdr = `frame ${i} (time ${a.time})`;
    const evLines = () => {
      const lines = [];
      const ev = cs.events ?? [];
      const evj = js.events ?? [];
      const showRange = (list, name, upto) => {
        for (let j = Math.max(0, upto - ctx); j < upto; j++) lines.push(`  ${name} #${j}: ${evText(list[j])}`);
      };
      showRange(ev, "reference", a.eventCount);
      showRange(evj, "port", b.eventCount);
      return lines;
    };
    if (a.time !== b.time) { add("frames", hdr, [`time: reference ${a.time} | port ${b.time}`]); return; }
    let d = firstDiff(a.queued, b.queued, "queued");
    if (d) { add("frames", hdr, [`${d.path}: ${d.kind}: reference ${short(d.cs)} | port ${short(d.js)}`]); return; }
    if (a.eventCount !== b.eventCount) {
      add("frames", hdr, [`eventCount: reference ${a.eventCount} | port ${b.eventCount}`, ...evLines()]);
      return;
    }
    apply(stE.cs, a.engine, "engine.");
    apply(stE.js, b.engine, "engine.");
    apply(stS.cs, a.stats, "stats.");
    apply(stS.js, b.stats, "stats.");
    for (const [sec, st] of [["stats", stS], ["engine", stE]]) {
      for (const k of [...st.cs.keys()].sort()) {
        const x = st.cs.get(k);
        const y = st.js.get(k);
        if (y === undefined && !st.js.has(k)) continue;
        if (!deepEqual(x, y)) {
          const dd = firstDiff(x, y, "");
          add("frames", `${hdr} ${sec}.${k}${dd && dd.path ? dd.path : ""}`, [
            `reference ${short(x)} | port ${short(y)}`,
            ...(a.queued.length ? [`inputs queued this frame: ${short(a.queued, 200)}`] : []),
            ...evLines(),
          ]);
          return;
        }
      }
    }
  }
  if (fa.length !== fb.length) add("frames", "count", [`reference ${fa.length} port ${fb.length}`]);
}

// ---------------------------------------------------------------------------------------------------------------
// CLI

function listOutputs(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return [p];
  return fs.readdirSync(p).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(p, f));
}

function firstLine(div) {
  return `${div.section}: ${div.where}`;
}

function main() {
  const argv = process.argv.slice(2);
  const pos = [];
  let summary = false;
  let only = null;
  let context = 3;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--summary") summary = true;
    else if (argv[i] === "--case") only = argv[++i];
    else if (argv[i] === "--context") context = Number(argv[++i]);
    else pos.push(argv[i]);
  }
  if (pos.length !== 2) {
    console.error("usage: compare.mjs <csOut> <jsOut> [--summary] [--case <id>] [--context N]");
    process.exit(2);
  }
  const [csOut, jsOut] = pos.map((p) => path.resolve(p));
  const csFiles = listOutputs(csOut);
  const jsIsDir = fs.statSync(jsOut).isDirectory();
  let bad = 0;
  let total = 0;
  for (const f of csFiles) {
    const id = path.basename(f, ".json");
    if (only && id !== only) continue;
    const jf = jsIsDir ? path.join(jsOut, path.basename(f)) : jsOut;
    total++;
    if (!fs.existsSync(jf)) { bad++; console.log(`${id}: no port output`); continue; }
    let r;
    try {
      r = compareOutputs(JSON.parse(fs.readFileSync(f, "utf8")), JSON.parse(fs.readFileSync(jf, "utf8")), { context });
    } catch (e) {
      bad++;
      console.log(`${id}: cannot compare: ${e.message}`);
      continue;
    }
    if (r.ok) { if (summary) console.log(`${id}: OK`); continue; }
    bad++;
    if (summary) { console.log(`${id}: ${firstLine(r.divergences[0])}`); continue; }
    console.log(`=== ${id}: ${r.divergences.length} divergent section(s)`);
    for (const d of r.divergences) {
      console.log(`  [${d.section}] ${d.where}`);
      for (const l of d.lines) console.log(`      ${l}`);
    }
  }
  console.log(`${total - bad}/${total} cases match`);
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
