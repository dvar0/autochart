#!/usr/bin/env node
"use strict";

// Runs the .NET reference harness: YARG.Core's real gameplay engine driven with scripted inputs.
//
//   node scripts/yarg-engine/runCs.cjs <case.json | dir-of-cases> <outDir> [--core <path>]
//   node scripts/yarg-engine/runCs.cjs --charts <listFile|songDir|corpusRoot>... <outDir>
//        [--instruments FiveFretGuitar,FiveFretBass,ProDrums,FourLaneDrums] [--difficulties Easy,...,ExpertPlus]
//        [--limit N] [--no-notes] [--strict] [--vocals] [--core <path>]
//   node scripts/yarg-engine/runCs.cjs --describe [outFile.md] [--core <path>]
//
// See FORMAT.md for the output.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync, execFileSync } = require("node:child_process");

const SOURCE_DIR = __dirname;

function fail(message) {
  console.error(message);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { positional: [], core: null, mode: "play", flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--core") opts.core = argv[++i];
    else if (a === "--charts") opts.mode = "charts";
    else if (a === "--describe") opts.mode = "describe";
    else if (["--instruments", "--difficulties", "--limit"].includes(a)) opts.flags[a] = argv[++i];
    else if (["--no-notes", "--strict", "--vocals"].includes(a)) opts.flags[a] = true;
    else if (a.startsWith("--")) fail(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  return opts;
}

function resolveCore(explicit) {
  const core = explicit || process.env.AUTOCHART_YARG_CORE_PATH
    || path.join(os.homedir(), ".local", "share", "autochart-tools", "YARG.Core-nightly");
  const csproj = path.join(path.resolve(core), "YARG.Core", "YARG.Core.csproj");
  if (!fs.existsSync(csproj)) fail(`YARG.Core not found at ${core} (use --core or AUTOCHART_YARG_CORE_PATH)`);
  return { root: path.resolve(core), csproj };
}

function xmlEscape(s) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function ensureBuilt(core) {
  const buildDir = process.env.AUTOCHART_YARG_ENGINE_BUILD
    || path.join(os.tmpdir(), "autochart-yarg-engine-harness");
  fs.mkdirSync(buildDir, { recursive: true });
  const sources = fs.readdirSync(SOURCE_DIR).filter(f => f.endsWith(".cs")).sort();
  const csproj = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable><LangVersion>latest</LangVersion><InvariantGlobalization>true</InvariantGlobalization><ServerGarbageCollector>false</ServerGarbageCollector><ConcurrentGarbageCollection>false</ConcurrentGarbageCollection><AssemblyName>Harness</AssemblyName><RootNamespace>YargEngineHarness</RootNamespace><EnableDefaultCompileItems>true</EnableDefaultCompileItems></PropertyGroup><ItemGroup><ProjectReference Include="${xmlEscape(core.csproj)}" /></ItemGroup></Project>`;
  let coreHead = "";
  try { coreHead = execFileSync("git", ["-C", core.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* not a git checkout */ }
  const hash = crypto.createHash("sha256");
  hash.update(csproj).update("\0").update(core.root).update("\0").update(coreHead);
  for (const f of sources) hash.update("\0" + f + "\0").update(fs.readFileSync(path.join(SOURCE_DIR, f)));
  const digest = hash.digest("hex");
  const dll = path.join(buildDir, "bin", "Release", "net10.0", "Harness.dll");
  const stamp = path.join(buildDir, "source.sha256");
  if (fs.existsSync(dll) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === digest) return dll;

  for (const f of fs.readdirSync(buildDir)) if (f.endsWith(".cs")) fs.rmSync(path.join(buildDir, f));
  for (const f of sources) fs.copyFileSync(path.join(SOURCE_DIR, f), path.join(buildDir, f));
  fs.writeFileSync(path.join(buildDir, "Harness.csproj"), csproj);
  const env = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" };
  const r = spawnSync("dotnet", ["build", path.join(buildDir, "Harness.csproj"), "-c", "Release", "-nologo", "-v", "q", "-clp:ErrorsOnly"], { stdio: "inherit", env });
  if (r.status !== 0) fail("dotnet build failed");
  fs.writeFileSync(stamp, digest);
  return dll;
}

function runDll(dll, args) {
  const r = spawnSync("dotnet", [dll, ...args], { stdio: "inherit", env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", DOTNET_gcServer: "0" } });
  return r.status === null ? 2 : r.status;
}

function isSongFolder(dir) {
  return ["notes.chart", "notes.mid", "notes.midi", "notes.txt", "song.ini"].some(f => fs.existsSync(path.join(dir, f)));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const core = resolveCore(opts.core);

  if (opts.mode === "describe") {
    const dll = ensureBuilt(core);
    process.exit(runDll(dll, ["describe", ...opts.positional.map(p => path.resolve(p))]));
  }

  if (opts.mode === "play") {
    if (opts.positional.length !== 2) fail("usage: runCs.cjs <case.json | dir-of-cases> <outDir> [--core <path>]");
    const [input, outDir] = opts.positional.map(p => path.resolve(p));
    if (!fs.existsSync(input)) fail(`${input} does not exist`);
    const files = fs.statSync(input).isDirectory()
      ? fs.readdirSync(input).filter(f => f.endsWith(".json")).sort().map(f => path.join(input, f))
      : [input];
    if (!files.length) fail(`no case files in ${input}`);
    const dll = ensureBuilt(core);
    fs.mkdirSync(outDir, { recursive: true });
    const list = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "autochart-yarg-cases-")), "cases.txt");
    fs.writeFileSync(list, files.join("\n") + "\n");
    const status = runDll(dll, ["play", outDir, "@" + list]);
    fs.rmSync(path.dirname(list), { recursive: true, force: true });
    process.exit(status);
  }

  // charts mode: the last positional is the output directory.
  if (opts.positional.length < 2) fail("usage: runCs.cjs --charts <listFile|songDir|corpusRoot>... <outDir> [options]");
  const outDir = path.resolve(opts.positional[opts.positional.length - 1]);
  const args = ["charts", outDir];
  for (const p of opts.positional.slice(0, -1).map(x => path.resolve(x))) {
    if (!fs.existsSync(p)) fail(`${p} does not exist`);
    if (fs.statSync(p).isDirectory()) args.push(isSongFolder(p) ? "--song" : "--root", p);
    else args.push("--list", p);
  }
  for (const k of ["--instruments", "--difficulties", "--limit"]) if (opts.flags[k]) args.push(k, String(opts.flags[k]));
  for (const k of ["--no-notes", "--strict", "--vocals"]) if (opts.flags[k]) args.push(k);
  const dll = ensureBuilt(core);
  process.exit(runDll(dll, args));
}

main();
