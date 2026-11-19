#!/usr/bin/env node
// Branch coverage for the JS port, with no dependencies beyond the repo's own Babel parser.
//
//   node scripts/yarg-engine/branchCov.mjs instrument <outDir> [--only engine]   copy the port to <outDir> with every
//                                            if/ternary/logical/loop test and switch case counted
//   node scripts/yarg-engine/branchCov.mjs report <hitsDir> <portDir> [--list]   merge the hit files written by runs
//
// Run a campaign against the instrumented copy like this (hits are written to AUTOCHART_BRANCH_OUT at exit):
//   AUTOCHART_YARG_PORT=<outDir> AUTOCHART_BRANCH_OUT=<hitsDir> node --import <outDir>/__bcRuntime.mjs scripts/yarg-engine/runJs.mjs <cases> <out>
// Only the files under the engine folder are counted by default. A "branch" is one outcome (true / false) of a test,
// the entry of a function, or one switch case.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const babelDir = path.join(HERE, "..", "..", "node_modules", "@babel");
const parser = require(path.join(babelDir, "parser"));

function walkFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

const RUNTIME = `
const hits = (globalThis.__bcHits ??= new Map());
globalThis.__bc = (id, v) => { let h = hits.get(id); if (!h) { h = [0, 0]; hits.set(id, h); } h[v ? 1 : 0]++; return v; };
globalThis.__bcf = (id) => { let h = hits.get(id); if (!h) { h = [0, 0]; hits.set(id, h); } h[1]++; };
import fs from "node:fs";
import path from "node:path";
process.on("exit", () => {
  const dir = process.env.AUTOCHART_BRANCH_OUT;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const o = {};
  for (const [k, v] of hits) o[k] = v;
  fs.writeFileSync(path.join(dir, "hits-" + process.pid + ".json"), JSON.stringify(o));
});
`;

function instrumentFile(src, rel, table) {
  const ast = parser.parse(src, { sourceType: "module", errorRecovery: false });
  const ins = []; // { pos, text, order }
  let seq = 0;
  const lineOf = (pos) => { let n = 1; for (let i = 0; i < pos; i++) if (src.charCodeAt(i) === 10) n++; return n; };
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const loc = (pos) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lineStarts[m] <= pos) lo = m; else hi = m - 1; } return lo + 1; };
  const reg = (kind, node) => { const id = table.length; table.push({ file: rel, kind, line: loc(node.start), text: src.slice(node.start, Math.min(node.end, node.start + 70)).replace(/\s+/g, " ") }); return id; };
  const wrap = (node, kind, depth) => {
    const id = reg(kind, node);
    ins.push({ pos: node.start, text: `globalThis.__bc(${id},(`, kind: "open", depth, n: seq++ });
    ins.push({ pos: node.end, text: "))", kind: "close", depth, n: seq++ });
  };
  const visit = (node, depth) => {
    if (!node || typeof node.type !== "string") return;
    switch (node.type) {
      case "IfStatement": case "ConditionalExpression": wrap(node.test, node.type === "IfStatement" ? "if" : "?:", depth); break;
      case "WhileStatement": case "DoWhileStatement": wrap(node.test, "while", depth); break;
      case "ForStatement": if (node.test) wrap(node.test, "for", depth); break;
      case "LogicalExpression": wrap(node.left, node.operator, depth); break;
      case "SwitchCase": {
        const id = reg("case", node);
        // count entry of the case body
        if (node.consequent.length) ins.push({ pos: node.consequent[0].start, text: `globalThis.__bcf(${id});`, kind: "open", depth, n: seq++ });
        else table[id].kind = "case-empty";
        break;
      }
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression": case "ClassMethod": case "ObjectMethod": case "ClassPrivateMethod": {
        const body = node.body;
        if (body && body.type === "BlockStatement") {
          const id = reg("fn", node);
          table[id].text = (node.key?.name ?? node.id?.name ?? "(anon)") + "()";
          ins.push({ pos: body.start + 1, text: `globalThis.__bcf(${id});`, kind: "open", depth: depth + 100000, n: seq++ });
        }
        break;
      }
      default: break;
    }
    for (const k of Object.keys(node)) {
      if (k === "loc" || k === "leadingComments" || k === "trailingComments") continue;
      const v = node[k];
      if (Array.isArray(v)) for (const c of v) visit(c, depth + 1);
      else if (v && typeof v === "object") visit(v, depth + 1);
    }
  };
  visit(ast.program, 0);
  // apply from the end; at one position closers (inner first) come before openers (outer first)
  ins.sort((a, b) => b.pos - a.pos || (a.kind === b.kind ? (a.kind === "open" ? b.depth - a.depth || b.n - a.n : a.depth - b.depth || a.n - b.n) : a.kind === "close" ? -1 : 1));
  // sorted descending by pos; for equal pos we insert in the order given, each insertion goes at pos, so the LAST inserted ends up first.
  let out = src;
  // group by pos so the textual order at one position is: closers (inner->outer), then openers (outer->inner)
  const byPos = new Map();
  for (const i of ins) { if (!byPos.has(i.pos)) byPos.set(i.pos, []); byPos.get(i.pos).push(i); }
  for (const pos of [...byPos.keys()].sort((a, b) => b - a)) {
    const list = byPos.get(pos);
    const closers = list.filter((x) => x.kind === "close").sort((a, b) => b.depth - a.depth || b.n - a.n);
    const openers = list.filter((x) => x.kind === "open").sort((a, b) => a.depth - b.depth || a.n - b.n);
    out = out.slice(0, pos) + closers.map((x) => x.text).join("") + openers.map((x) => x.text).join("") + out.slice(pos);
  }
  return out;
}

function instrument(outDir, only) {
  const portDir = path.join(HERE, "..", "..", "src", "lib", "play", "yarg");
  fs.rmSync(outDir, { recursive: true, force: true });
  const table = [];
  for (const f of walkFiles(portDir)) {
    const rel = path.relative(portDir, f);
    const dst = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (f.endsWith(".js") && rel.startsWith(only + path.sep)) {
      fs.writeFileSync(dst, instrumentFile(fs.readFileSync(f, "utf8"), rel, table));
    } else fs.copyFileSync(f, dst);
  }
  fs.writeFileSync(path.join(outDir, "__bcRuntime.mjs"), RUNTIME);
  fs.writeFileSync(path.join(outDir, "__bcTable.json"), JSON.stringify(table));
  console.log(`instrumented ${new Set(table.map((t) => t.file)).size} files, ${table.length} sites`);
}

function report(hitsDir, portDir, list) {
  const table = JSON.parse(fs.readFileSync(path.join(portDir, "__bcTable.json"), "utf8"));
  const total = new Map();
  for (const hd of String(hitsDir).split(",")) {
    for (const f of fs.readdirSync(hd)) {
      if (!f.startsWith("hits-")) continue;
      const j = JSON.parse(fs.readFileSync(path.join(hd, f), "utf8"));
      for (const [k, v] of Object.entries(j)) { const t = total.get(k) ?? [0, 0]; t[0] += v[0]; t[1] += v[1]; total.set(k, t); }
    }
  }
  const per = new Map();
  const missing = [];
  table.forEach((s, id) => {
    const h = total.get(String(id)) ?? [0, 0];
    const outcomes = s.kind === "fn" || s.kind === "case" ? [["entered", h[1]]] : s.kind === "case-empty" ? [] : [["false", h[0]], ["true", h[1]]];
    const p = per.get(s.file) ?? { n: 0, hit: 0 };
    for (const [name, c] of outcomes) { p.n++; if (c > 0) p.hit++; else missing.push({ ...s, id, outcome: name }); }
    per.set(s.file, p);
  });
  let n = 0, hit = 0;
  for (const [f, p] of [...per].sort()) { n += p.n; hit += p.hit; console.log(`${f.padEnd(58)} ${String(p.hit).padStart(4)}/${String(p.n).padEnd(4)} ${(100 * p.hit / p.n).toFixed(1)}%`); }
  console.log(`TOTAL ${hit}/${n} branches ${(100 * hit / n).toFixed(1)}%  (${missing.length} not taken)`);
  if (list) for (const m of missing) console.log(`  ${m.file}:${m.line}  [${m.kind} never ${m.outcome}]  ${m.text}`);
  return { n, hit, missing };
}

const [cmd, a, b, c] = process.argv.slice(2);
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  if (cmd === "instrument") instrument(path.resolve(a), (process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "engine"));
  else if (cmd === "report") report(a.split(",").map((x) => path.resolve(x)).join(","), path.resolve(b), process.argv.includes("--list"));
  else { console.error("usage: branchCov.mjs instrument <outDir> | report <hitsDir> <portDir> [--list]"); process.exit(2); }
}
export { report };
