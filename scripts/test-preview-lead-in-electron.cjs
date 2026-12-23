// Real React + Electron regressions for lead-in audio on part takes
// (vocals, bass, drums), their editors, compare and stems.
// Run with: npx electron scripts/test-preview-lead-in-electron.cjs
//
// Uses only synthetic silent WAVs, synthetic mel tables and an in-memory
// bridge/library (no user data, no real project files).
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { build } = require('esbuild');
const fakeStemLookWorker = {
  name: 'fake-stem-look-worker',
  setup(build) {
    build.onResolve({ filter: /\\?worker&inline$/ }, (args) => ({ path: args.path, namespace: 'fake-worker' }));
    build.onLoad({ filter: /.*/, namespace: 'fake-worker' }, () => ({
      loader: 'js',
      contents: `
        const paths = new Set();
        export default class FakeStemLookWorker {
          constructor() { this.onmessage = null; this.onerror = null; }
          postMessage(data) {
            const send = (payload, transfer) => setTimeout(() => this.onmessage?.({ data: payload }), 0);
            if (data.type === 'tables') {
              paths.add(data.path);
              const level = new Float32Array(24).fill(0.5);
              const levels = { mix: level };
              for (const id of data.rowIds || []) levels[id] = level;
              send({ type: 'levels', path: data.path, levels }, []);
            } else if (data.type === 'graph') {
              send({ type: 'graph', id: data.id, graph: {\n                frameSeconds: 512 / 22050, nFrames: 24,\n                level: new Float32Array(24).fill(0.5), onset: new Float32Array(24).fill(0),\n              } }, []);
            } else if (data.type === 'lanes') {
              send({ type: 'lanes', id: data.id, levels: {} }, []);
            } else if (data.type === 'stack') {
              send({ type: 'stack', id: data.id, seconds: 1, channels: [], images: {} }, []);
            } else if (data.type === 'gains') {
              send({ type: 'gains', id: data.id, nMels: 4, nFrames: 24, gains: new Uint16Array(96).fill(32768) }, []);
            } else if (data.type === 'wave') {
              (window.__wavePaths ||= []).push(data.path);
              send({ type: 'wave', key: data.key, peaks: new Float32Array(12).fill(0.3), rate: 210 }, []);
            }
          }
        }
      `,
    }));
  },
};

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.on('window-all-closed', () => {});

const RATE = 44100;
const wavBytesFor = (seconds) => 44 + Math.round(seconds * RATE) * 2;
const manifest = require('../engine/manifest.json');
const generatorIds = [
  'autochart.fretformer.v3-guitar-onnx',
  'autochart.fretformer.v3-bass-onnx',
  'autochart.fretformer.v3-drums-onnx',
  'autochart.fretformer.v3-vocals-small-onnx',
];
const testGenerators = generatorIds.map((id) => ({
  ...manifest.generators.find((generator) => generator.id === id),
  setup: { ready: true },
}));

async function main() {
  // Metadata propagation from a generated part take through an edit and a
  // reload (the preview must see the same lead-in and padded cache path).
  const { buildGeneratedVersion } = await import('../shared/generatedVersion.js');
  const { partTakeUpdate } = await import('../shared/partTake.js');
  const { makeEditedVersion } = await import('../src/pages/generate/edit/chartEditor.js');
  const chart = '[Song]\n{\n Resolution = 192\n}\n[SyncTrack]\n{\n 0 = B 120000\n}\n[ExpertVocals]\n{\n 845 = N 0 0\n}\n';
  const result = {
    jobId: 'job-part-lead',
    chartText: chart,
    generatorId: 'autochart.fretformer.v3-vocals-small-onnx',
    generatorLabel: 'Vocals Small',
    sourceTransform: { kind: 'lead-in-silence', leadInSilenceSeconds: 2, leadInSilenceMs: 2000, key: 'lead-in:2000', label: '+2s lead-in' },
    analysisAudioPath: '/cache/vocals-padded.wav',
    audioSha256: 'abc',
    report: { vocals: { format: 1, resolution: 192, offset: 0, sync: { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [] }, lines: [{ id: 'lead', notes: [[845, 192, 60, 'la']], percussion: [], phrases: [[845, 192]], star: [] }] } },
  };
  const update = partTakeUpdate({ id: 'song', parts: {}, meta: {} }, result, { part: 'vocals', versionName: 'Vocals Take' });
  assert.equal(update.savedVersion.meta.leadInSilenceMs, 2000);
  assert.equal(update.savedVersion.meta.analysisAudioPath, '/cache/vocals-padded.wav');
  const edited = makeEditedVersion(update.savedVersion, update.savedVersion.chart.text, 'Vocals Edit', null, [update.savedVersion]);
  assert.equal(edited.meta.leadInSilenceMs, 2000);
  assert.equal(edited.meta.analysisAudioPath, '/cache/vocals-padded.wav');
  console.log('Part take lead-in metadata survives edits');

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'autochart-preview-lead-'));
  let win;
  try {
    await build({
      stdin: {
        contents: `
          import React, { useEffect, useRef, useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import GeneratePage from './src/pages/generate/GeneratePage.jsx';
          import { recordToImported } from './src/services/songLibrary.js';
          import { makeEditedVersion } from './src/pages/generate/edit/chartEditor.js';
          import { previewTakeFor, resolvePreviewAudioSource } from './src/pages/generate/useGenerateProject.js';
          import { encodeMelTables } from './engine/lib/onnx/melTables.mjs';

          const RATE = 44100;
          function makeAudio(seconds) {
            const samples = Math.round(seconds * RATE);
            const buffer = new ArrayBuffer(44 + samples * 2);
            const view = new DataView(buffer);
            const word = (at, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(at + i, s.charCodeAt(i)); };
            word(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true);
            word(8, 'WAVE'); word(12, 'fmt '); view.setUint32(16, 16, true);
            view.setUint16(20, 1, true); view.setUint16(22, 1, true);
            view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true);
            view.setUint16(32, 2, true); view.setUint16(34, 16, true);
            word(36, 'data'); view.setUint32(40, samples * 2, true);
            return buffer;
          }
          const chartText = (section, tick) => '[Song]\\n{\\n Resolution = 192\\n}\\n[SyncTrack]\\n{\\n 0 = B 120000\\n}\\n[' + section + ']\\n{\\n ' + tick + ' = N 0 0\\n}\\n';
          const transform = (ms) => ({ kind: ms ? 'lead-in-silence' : 'original', leadInSilenceSeconds: ms / 1000, leadInSilenceMs: ms, key: 'lead-in:' + ms, label: ms ? '+' + (ms / 1000) + 's lead-in' : 'No lead-in' });
          const metaFor = (ms, path, generatorId) => ({
            noteCount: 1, durationSec: 8 + ms / 1000, generatorId,
            sourceVariantKey: 'lead-in:' + ms, sourceVariantLabel: ms ? '+' + (ms / 1000) + 's lead-in' : 'No lead-in',
            leadInSilenceMs: ms, analysisAudioPath: path || null, analysisAudioSha256: path ? 'hash' : null,
          });
          function take({ id, name, part, tick, leadInMs, path, generatorId, section }) {
            if (part === 'vocals') {
              return {
                id, name, source: 'generated', status: 'charted', part, createdAt: 1, updatedAt: 1,
                settings: { difficulty: 'expert', model: 'Vocals Small' },
                meta: metaFor(leadInMs, path, generatorId),
                provenance: { sourceTransform: transform(leadInMs) },
                vocals: {
                  format: 1, source: 'model', resolution: 192, offset: 0,
                  sync: { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [] },
                  lines: [{ id: 'lead', notes: [[tick, 192, 60, 'la']], percussion: [], phrases: [[tick, 192]], star: [] }],
                },
              };
            }
            return {
              id, name, source: 'generated', status: 'charted', part, createdAt: 1, updatedAt: 1,
              settings: { difficulty: 'expert', model: 'Fretformer 3' },
              meta: metaFor(leadInMs, path, generatorId),
              provenance: { sourceTransform: transform(leadInMs) },
              chart: { text: chartText(section, tick) },
            };
          }
          window.__makeAudio = makeAudio;
          window.__tables = async () => {
            const channels = ['vocals', 'drums', 'bass', 'guitar', 'other', 'piano'];
            const mel = () => { const a = new Float32Array(4 * 24); a.fill(0); return a; };
            const mels = Object.fromEntries(channels.map((name) => [name, { mel: mel(), nMels: 4, nFrames: 24 }]));
            return (await encodeMelTables({ recipe: 'mel_stems', channels, samples: RATE * 8, peak: 0, mels })).buffer;
          };
          window.buildFixture = async () => {
            window.__cacheFiles = {};
            window.__cacheUrls = {};
            window.__readHooks = {};
            window.__readCalls = [];
            window.__urlCalls = [];
            const tableBytes = await window.__tables();
            for (const p of ['tables:0', 'tables:2000', 'tables:3000']) window.__cacheFiles[p] = tableBytes.slice(0);
            // Padded analysis audio (8s song + lead-in silence).
            window.__cacheFiles['cache:g_lead2'] = makeAudio(10);
            window.__cacheFiles['cache:g_lead3'] = makeAudio(11);
            window.__cacheFiles['cache:v_lead2'] = makeAudio(10);
            window.__cacheFiles['cache:v_lead3'] = makeAudio(11);
            window.__cacheFiles['cache:b_lead2'] = makeAudio(10);
            window.__cacheFiles['cache:d_lead2'] = makeAudio(10);
            window.__cacheFiles['cache:edited_v_lead2'] = makeAudio(10);
            // Streamed padded audio (a large file goes through the URL path).
            const streamUrl = URL.createObjectURL(new Blob([makeAudio(11)], { type: 'audio/wav' }));
            window.__cacheUrls['cache:v_stream3'] = { url: streamUrl, size: 40 * 1024 * 1024 };
            window.__streamUrl = streamUrl;
            const gZero = take({ id: 'g_zero', name: 'Guitar Zero', part: 'guitar', tick: 77, leadInMs: 0, generatorId: 'autochart.fretformer.v3-guitar-onnx', section: 'ExpertSingle' });
            const gLead2 = take({ id: 'g_lead2', name: 'Guitar Lead 2', part: 'guitar', tick: 845, leadInMs: 2000, path: 'cache:g_lead2', generatorId: 'autochart.fretformer.v3-guitar-onnx', section: 'ExpertSingle' });
            const gLead3 = take({ id: 'g_lead3', name: 'Guitar Lead 3', part: 'guitar', tick: 1229, leadInMs: 3000, path: 'cache:g_lead3', generatorId: 'autochart.fretformer.v3-guitar-onnx', section: 'ExpertSingle' });
            const gLead3NoPath = take({ id: 'g_lead3_nopath', name: 'Guitar No Path 3', part: 'guitar', tick: 1229, leadInMs: 3000, generatorId: 'autochart.fretformer.v3-guitar-onnx', section: 'ExpertSingle' });
            const vZero = take({ id: 'v_zero', name: 'Vocals Zero', part: 'vocals', tick: 77, leadInMs: 0, generatorId: 'autochart.fretformer.v3-vocals-small-onnx' });
            const vLead2 = take({ id: 'v_lead2', name: 'Vocals Lead 2', part: 'vocals', tick: 845, leadInMs: 2000, path: 'cache:v_lead2', generatorId: 'autochart.fretformer.v3-vocals-small-onnx' });
            const vLead3 = take({ id: 'v_lead3', name: 'Vocals Lead 3', part: 'vocals', tick: 1229, leadInMs: 3000, path: 'cache:v_lead3', generatorId: 'autochart.fretformer.v3-vocals-small-onnx' });
            const vStream = take({ id: 'v_stream', name: 'Vocals Stream 3', part: 'vocals', tick: 1229, leadInMs: 3000, path: 'cache:v_stream3', generatorId: 'autochart.fretformer.v3-vocals-small-onnx' });
            const vMissing = take({ id: 'v_missing', name: 'Vocals Missing Cache', part: 'vocals', tick: 845, leadInMs: 2000, path: 'cache:missing_vocals', generatorId: 'autochart.fretformer.v3-vocals-small-onnx' });
            const vNoPath = take({ id: 'v_nopath', name: 'Vocals No Path', part: 'vocals', tick: 845, leadInMs: 2000, generatorId: 'autochart.fretformer.v3-vocals-small-onnx' });
            const vEdited = { ...take({ id: 'v_edited', name: 'Vocals Edit 1', part: 'vocals', tick: 845, leadInMs: 2000, path: 'cache:edited_v_lead2', generatorId: 'autochart.fretformer.v3-vocals-small-onnx' }), meta: { ...metaFor(2000, 'cache:edited_v_lead2', 'autochart.fretformer.v3-vocals-small-onnx'), edited: true, editedFromId: 'v_lead2' }, parentId: 'v_lead2' };
            const bZero = take({ id: 'b_zero', name: 'Bass Zero', part: 'bass', tick: 77, leadInMs: 0, generatorId: 'autochart.fretformer.v3-bass-onnx', section: 'ExpertDoubleBass' });
            const bLead2 = take({ id: 'b_lead2', name: 'Bass Lead 2', part: 'bass', tick: 845, leadInMs: 2000, path: 'cache:b_lead2', generatorId: 'autochart.fretformer.v3-bass-onnx', section: 'ExpertDoubleBass' });
            const dZero = take({ id: 'd_zero', name: 'Drums Zero', part: 'drums', tick: 77, leadInMs: 0, generatorId: 'autochart.fretformer.v3-drums-onnx', section: 'ExpertDrums' });
            const dLead2 = take({ id: 'd_lead2', name: 'Drums Lead 2', part: 'drums', tick: 845, leadInMs: 2000, path: 'cache:d_lead2', generatorId: 'autochart.fretformer.v3-drums-onnx', section: 'ExpertDrums' });
            // Edits and generated takes keep their analysis audio path and lead-in.
            const editedGuitar = makeEditedVersion(gLead2, gLead2.chart.text, 'Guitar Lead 2 Edit', null, [gLead2]);
            const artifact = (id, ms, path) => ({
              id, engineId: id, name: 'Separation ' + ms, status: 'ready', profile: 'Standard Demucs',
              sourceTransform: transform(ms), sourceVariantKey: 'lead-in:' + ms,
              stems: {}, stemSets: { mel_stems: { stems: {}, melTables: { path, identity: { id } } } },
              cache: { workspace: '/fixture/' + id },
            });
            const record = {
              schemaVersion: 2, id: 'fixture_song', source: 'generated', status: 'charted',
              createdAt: 1, updatedAt: 1,
              meta: { title: 'Lead Fixture', artist: 'Test', durationSec: 8, noteCount: 1 },
              settings: { difficulty: 'expert', activeVersionId: 'g_zero' },
              chart: { text: gZero.chart.text },
              arrangements: [],
              versions: [gZero, gLead2, gLead3, gLead3NoPath, editedGuitar],
              sourceArtifacts: { demucs: { activeId: 'demucs_default', activeBySourceVariant: {}, items: [artifact('sep0', 0, 'tables:0'), artifact('sep2000', 2000, 'tables:2000')] } },
              parts: {
                vocals: { takes: [vZero, vLead3, vStream, vMissing, vNoPath, vEdited, vLead2], slots: { easy: '', medium: '', hard: '', expert: 'v_lead2' }, removed: [], meta: {} },
                bass: { takes: [bZero, bLead2], slots: { easy: '', medium: '', hard: '', expert: 'b_lead2' }, removed: [], meta: {} },
                drums: { takes: [dZero, dLead2], slots: { easy: '', medium: '', hard: '', expert: 'd_lead2' }, removed: [], meta: {} },
              },
            };
            window.__record = record;
            const imported = await recordToImported(record, { audioBuffer: makeAudio(8) });
            window.__fixture = imported;
            return {
              sourceBytes: imported.audioBuffer.byteLength,
              versions: imported.versions.map((v) => [v.id, v.meta.leadInSilenceMs, v.track?.notes?.[0]?.time]),
            };
          };
          // A second fixture with its own song/media and one lead-in guitar take.
          window.buildSwapFixture = async ({ id, sourceSeconds = 8, analysisPath, analysisSeconds, leadInMs = 2000, tick = 845, name }) => {
            const takeId = 'take_' + id;
            const item = {
              id: takeId, name: name || ('Guitar ' + id), source: 'generated', status: 'charted', part: 'guitar', createdAt: 1, updatedAt: 1,
              settings: { difficulty: 'expert', model: 'Fretformer 3' },
              meta: metaFor(leadInMs, analysisPath, 'autochart.fretformer.v3-guitar-onnx'),
              provenance: { sourceTransform: transform(leadInMs) },
              chart: { text: chartText('ExpertSingle', tick) },
            };
            if (analysisPath && analysisSeconds) window.__cacheFiles[analysisPath] = makeAudio(analysisSeconds);
            const record = {
              schemaVersion: 2, id, source: 'generated', status: 'charted', createdAt: 1, updatedAt: 1,
              meta: { title: id, artist: 'Test', durationSec: sourceSeconds, noteCount: 1 },
              settings: { difficulty: 'expert', activeVersionId: takeId },
              chart: { text: item.chart.text },
              arrangements: [], versions: [item], parts: {},
              sourceArtifacts: { demucs: { activeId: 'demucs_default', activeBySourceVariant: {}, items: [] } },
            };
            const imported = await recordToImported(record, { audioBuffer: makeAudio(sourceSeconds) });
            return imported;
          };
          // A project restored from an export (autochart.json): the audio already
          // holds the lead-in and the restored takes are on the original timeline.
          window.buildRestoredFixture = async (project, activeVersionId, sourceSeconds) => {
            const record = {
              schemaVersion: 2, id: 'restored_fixture', source: 'generated', status: 'charted', createdAt: 1, updatedAt: 1,
              meta: { title: 'Restored Fixture', artist: 'Test', durationSec: sourceSeconds, noteCount: 1 },
              settings: { difficulty: 'expert', activeVersionId },
              chart: project.chart || { text: '' },
              arrangements: project.arrangements || [],
              versions: project.versions || [],
              parts: project.parts || {},
              sourceArtifacts: { demucs: { activeId: 'demucs_default', activeBySourceVariant: {}, items: [] } },
            };
            return recordToImported(record, { audioBuffer: makeAudio(sourceSeconds) });
          };
          // Pure coverage of the compare/active-take resolution too.
          window.resolveSource = (take, previewAudio, sourceAudioBuffer) => resolvePreviewAudioSource(take, { previewAudio, sourceAudioBuffer });
          window.pickCompare = (versions) => previewTakeFor({ previewMode: 'compare', selectedCompareVersions: versions }).id;
          window.pickPart = (part, partTake, selectedSingleVersion) => previewTakeFor({ previewMode: 'single', part, partTake, selectedSingleVersion })?.id || null;

          const root = createRoot(document.getElementById('root'));
          window.mount = (fixture) => root.render(<GeneratePage importedSong={fixture} active theme="light" />);
          window.unmount = () => root.render(<div />);
          window.__ready = true;
        `,
        resolveDir: path.resolve(__dirname, '..'),
        loader: 'jsx',
      },
      alias: { '@autochart/chart-writer': path.resolve(__dirname, '../shared/chartWriter.js') },
      bundle: true,
      plugins: [fakeStemLookWorker],
      loader: { '.woff2': 'dataurl' },
      outfile: path.join(temp, 'app.js'),
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env.DEV': 'true' },
      logLevel: 'silent',
    });
    await fs.copyFile(path.join(__dirname, '../src/styles.css'), path.join(temp, 'app.css'));
    const bridgeScript = `
      window.__cacheFiles = {};
      window.__cacheUrls = {};
      window.__readHooks = {};
      window.__readCalls = [];
      window.__urlCalls = [];
      window.__bridgePlatform = 'linux';
      function makeBridge() {
        const platform = window.__bridgePlatform;
        const libraryRecord = () => window.__record;
        return {
          platform,
          settings: {
            isAvailable: () => true,
            get: async () => ({ setupComplete: true, cloneHeroLibraryFolder: '/fixture/library', theme: 'light', language: 'en' }),
            update: async (patch) => ({ setupComplete: true, cloneHeroLibraryFolder: '/fixture/library', ...patch }),
          },
          files: {
            registerGenerationInput: async () => null,
            registerLibraryAsset: async () => null,
          },
          window: {
            setFullscreen: async (active) => { window.__fullscreen = active; },
            isFullscreen: async () => Boolean(window.__fullscreen),
            onFullscreenChange: () => () => {},
            onCloseRequest: () => () => {},
          },
          library: {
            isAvailable: () => platform !== 'web',
            getSong: async () => libraryRecord(),
            saveSong: async (payload) => payload.record,
            patchSong: async (payload) => ({ ...libraryRecord(), ...(payload?.record || {}) }),
            listSongs: async () => [],
            getAssetUrl: async () => null,
            getAssetSource: async () => null,
          },
          engine: {
            isAvailable: () => true,
            acceptsAudioBlobs: platform === 'web',
            getManifest: async () => ({
              available: true,
              generators: window.__testGenerators,
              setup: { ready: true, status: 'ready', platform, arch: 'x64' },
              preferences: {},
            }),
            readDemucsStem: async ({ path }) => {
              window.__readCalls.push(path);
              const queue = window.__readHooks?.[path];
              const hook = queue && queue.length ? queue.shift() : null;
              if (hook) {
                await hook.wait;
                if (hook.error) throw hook.error;
                return hook.data.slice(0);
              }
              const data = window.__cacheFiles[path];
              if (!data) throw new Error('missing cache file ' + path);
              return data.slice(0);
            },
            readEngineCacheUrl: async ({ path }) => {
              window.__urlCalls.push(path);
              if (platform === 'web') return null;
              return window.__cacheUrls[path] || null;
            },
            onJobEvent: () => () => {},
            decodeAudioWindow: async () => { throw new Error('not used'); },
            cancelAudioWindows: async () => {},
          },
          modelSetup: {
            isAvailable: () => platform !== 'web',
            scan: async () => ({ readyGeneratorIds: window.__testGenerators.map((g) => g.id), packs: [], components: [] }),
            install: async () => {},
            remove: async () => {},
            onInstallEvent: () => () => {},
          },
          hardware: {
            isAvailable: () => false,
            probe: async () => ({ selectedMode: 'cpu' }),
          },
          usage: { count: () => {} },
          feedback: { isAvailable: () => false, send: async () => ({ ok: true }) },
          notices: { open: async () => {} },
        };
      }
      window.rebuildBridge = () => { window.autochart = makeBridge(); };
      window.rebuildBridge();
    `;
    await fs.writeFile(
      path.join(temp, 'index.html'),
      `<meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script>window.__testGenerators = ${JSON.stringify(testGenerators)};${bridgeScript}</script><script src="app.js"></script>`
    );
    win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    const errors = [];
    win.webContents.on('console-message', (event) => {
      const text = String(event?.message || '');
      const lvl = event?.level;
      if ((lvl === 'error' || lvl === 3) && !text.includes('Electron Security Warning')) errors.push(text);
    });
    await win.loadFile(path.join(temp, 'index.html'));
    const evaluate = (code) => win.webContents.executeJavaScript(code, true);
    const waitFor = async (code, label, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      let value;
      for (;;) {
        value = await evaluate(code);
        if (value) return value;
        if (Date.now() > deadline) {
          throw new Error(`Timed out: ${label}\n${await evaluate('document.body.innerText.slice(0, 400)')}\n${errors.join('\n')}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const click = async (selector) => {
      await waitFor(`document.querySelector(${JSON.stringify(selector)})`, `selector ${selector}`);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    const clickPart = async (part) => {
      const labels = { guitar: 'Guitar', bass: 'Bass', drums: 'Drums', vocals: 'Vocals' };
      await click(`.part-pill[aria-label="${labels[part]}"]`);
    };
    const clickTab = async (tab) => click(`.work-tabs [data-tab="${tab}"]`);
    const clickTake = async (name) => {
      await waitFor(`(() => {
        const found = [...document.querySelectorAll('.take-card')].find((card) => card.textContent.includes(${JSON.stringify(name)}));
        if (found) return found;
        const folded = document.querySelector('.take-stack-toggle:not(.open)');
        if (folded) folded.click();
        return null;
      })()`, `take ${name}`);
      await evaluate(`[...document.querySelectorAll('.take-card')].find((card) => card.textContent.includes(${JSON.stringify(name)})).click()`);
    };
    const highwayProps = () => evaluate(`(() => {
      const node = document.querySelector('.single-preview');
      if (!node) return null;
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let fiber = node[key];
      while (fiber && !(fiber.memoizedProps && 'audioLeadInSeconds' in fiber.memoizedProps)) fiber = fiber.return;
      const p = fiber ? fiber.memoizedProps : null;
      if (!p) return null;
      return {
        hasBuffer: Boolean(p.audioBuffer),
        bufferBytes: p.audioBuffer ? p.audioBuffer.byteLength : 0,
        url: p.audioUrl || null,
        durationHint: p.audioDurationHint || 0,
        lead: p.audioLeadInSeconds || 0,
        videoOffset: p.videoOffset || 0,
        note0: p.track?.notes?.[0]?.time ?? null,
        streamKey: p.audioStream?.key || null,
        stemOffset: p.stemGraph?.offset ?? null,
      };
    })()`);
    const engineState = () => evaluate(`(() => {
      const e = window.__highway?.engine;
      if (!e) return null;
      return {
        hasAudio: e.hasAudio,
        streamMode: e.streamMode,
        bufferDuration: e.buffer ? e.buffer.duration : 0,
        mediaDuration: e.media ? (Number.isFinite(e.media.duration) ? e.media.duration : 0) : 0,
        durationHint: e.durationHint || 0,
        duration: e.duration || 0,
        running: Boolean(e.running),
        songTime: e.songTime || 0,
        transportDisabled: document.querySelector('.single-preview .transport-btn')?.disabled ?? null,
      };
    })()`);
    const waitHighway = (label, check) => waitFor(`(() => {
      const node = document.querySelector('.single-preview');
      if (!node) return false;
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let fiber = node[key];
      while (fiber && !(fiber.memoizedProps && 'audioLeadInSeconds' in fiber.memoizedProps)) fiber = fiber.return;
      const p = fiber ? fiber.memoizedProps : null;
      if (!p) return false;
      const h = {
        hasBuffer: Boolean(p.audioBuffer), bufferBytes: p.audioBuffer ? p.audioBuffer.byteLength : 0,
        url: p.audioUrl || null, durationHint: p.audioDurationHint || 0,
        lead: p.audioLeadInSeconds || 0, videoOffset: p.videoOffset || 0,
        note0: p.track?.notes?.[0]?.time ?? null, streamKey: p.audioStream?.key || null,
      };
      const e = window.__highway?.engine;
      return Boolean(((${check})(h, e)));
    })()`, label).then(() => highwayProps());
    const assertSingle = async (label, { lead, note, seconds, stream = false }) => {
      const props = await waitHighway(`${label} props`, `(h, e) => h.lead === ${lead} && Math.abs((h.note0 ?? -1) - ${note}) < 0.02 && ${stream ? 'h.url && !h.hasBuffer' : `h.hasBuffer && h.bufferBytes === ${wavBytesFor(seconds)}`} && e && e.hasAudio`);
      await waitFor(`(() => { const e = window.__highway?.engine; return Boolean(e && e.hasAudio && (${stream ? 'e.streamMode' : '!e.streamMode && Math.abs(e.buffer.duration - ' + seconds + ') < 0.05'})); })()`, `${label} engine`);
      const state = await engineState();
      assert.equal(props.lead, lead, `${label}: lead-in prop`);
      assert.ok(Math.abs(props.note0 - note) < 0.02, `${label}: chart note stays on its padded timeline (${props.note0})`);
      assert.ok(Math.abs(props.videoOffset - lead) < 0.001, `${label}: video offset matches baked lead-in`);
      if (stream) {
        assert.equal(props.hasBuffer, false, `${label}: streaming take has no decoded buffer`);
        assert.ok(props.url, `${label}: streaming take mounts its URL`);
        assert.ok(Math.abs(props.durationHint - seconds) < 0.15, `${label}: streamed duration hint (${props.durationHint})`);
        assert.equal(state.streamMode, true, `${label}: engine streams the padded audio`);
        assert.ok(Math.abs(state.duration - seconds) < 0.15, `${label}: streamed engine duration (${state.duration})`);
      } else {
        assert.equal(props.bufferBytes, wavBytesFor(seconds), `${label}: mounted padded/unpadded WAV bytes`);
        assert.equal(state.streamMode, false, `${label}: engine uses decoded audio`);
        assert.ok(Math.abs(state.bufferDuration - seconds) < 0.05, `${label}: decoded duration ${state.bufferDuration}`);
      }
      return { props, state };
    };
    const clickPlayPause = async () => {
      await click('.single-preview .transport-btn:not(.ghost)');
    };
    const joinProps = () => evaluate(`(() => {
      const node = document.querySelector('.joined-compare-shell');
      if (!node) return null;
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let fiber = node[key];
      while (fiber && !(fiber.memoizedProps && 'charts' in fiber.memoizedProps)) fiber = fiber.return;
      const p = fiber ? fiber.memoizedProps : null;
      if (!p) return null;
      return {
        charts: (p.charts || []).map((c) => ({ id: c.id, offset: c.compareOffset, note0: c.track?.notes?.[0]?.time ?? null })),
        hasBuffer: Boolean(p.audioBuffer),
        bufferBytes: p.audioBuffer ? p.audioBuffer.byteLength : 0,
        url: p.audioUrl || null,
        durationHint: p.audioDurationHint || 0,
        videoOffset: p.videoOffset || 0,
      };
    })()`);
    // The node can point at the fiber of the render before, so the error is read
    // from both.
    const fiberProject = (selector) => evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return null;
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let fiber = node[key];
      while (fiber && !(fiber.memoizedProps && fiber.memoizedProps.project)) fiber = fiber.return;
      const p = fiber?.memoizedProps?.project;
      return p ? { lead: p.audioLeadInSeconds || 0, videoOffset: p.activeVideoOffset || 0, trackNote0: p.track?.notes?.[0]?.time ?? null, error: p.previewAudioError || fiber.alternate?.memoizedProps?.project?.previewAudioError || '' } : null;
    })()`);

    await waitFor('window.__ready', 'harness ready');
    const summary = await evaluate('window.buildFixture()');
    assert.equal(summary.sourceBytes, wavBytesFor(8));
    evaluate('window.mount(window.__fixture)');
    await waitFor('document.querySelector(".single-preview .transport-btn:not(:disabled)")', 'guitar preview ready');
    await assertSingle('guitar zero-lead', { lead: 0, note: 77 / 384, seconds: 8 });

    // Vocals with lead-in (the reported bug): padded audio, not the source.
    await clickPart('vocals');
    await assertSingle('vocals lead-in 2s', { lead: 2, note: 845 / 384, seconds: 10 });
    let reads = await evaluate('window.__readCalls.slice()');
    assert.deepEqual(reads.filter((p) => p.startsWith('cache:')), ['cache:v_lead2'], 'vocals lead take reads its own padded cache file');
    // From the top, playback starts with the lead-in silence and the chart
    // stays aligned. (Switching takes preserves the song position, so restart.)
    await click('.single-preview .transport-btn.ghost.icon-only[aria-label="Restart from the beginning"]');
    await waitFor('Math.abs(window.__highway.engine.songTime) < 0.05', 'vocals preview at top');
    await clickPlayPause();
    await waitFor('window.__highway.engine.running && window.__highway.engine.songTime > 0.08', 'vocals preview playing');
    const early = await evaluate('window.__highway.engine.songTime');
    assert.ok(early >= 0 && early < 2, `preview is still in the lead-in (${early.toFixed(2)}s)`);
    await clickPlayPause();
    await waitFor('!window.__highway.engine.running', 'vocals preview paused');

    // Vocals editor: the same lead-in stays on the stage and in the roll.
    await evaluate('window.__wavePaths = []');
    await clickTab('edit');
    await waitFor('document.querySelector(".vroll")', 'vocals roll rendered');
    await assertSingle('vocals edit stage', { lead: 2, note: 845 / 384, seconds: 10 });
    const vocalEditor = await fiberProject('.vedit-roll');
    assert.equal(vocalEditor?.lead, 2, 'vocals editor project keeps the take lead-in');
    assert.equal(vocalEditor?.videoOffset, 2, 'vocals editor project keeps the video offset');
    await waitFor('(window.__wavePaths || []).includes("tables:2000")', 'vocals editor waveform uses the take lead-in separation');
    const vocalRollStem = await waitFor(`(() => {
      const node = document.querySelector('.vroll');
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let f = node[key];
      while (f && !(f.memoizedProps && 'ed' in f.memoizedProps)) f = f.return;
      const stem = f?.memoizedProps?.stem;
      return stem && typeof stem.offset === 'number' && typeof stem.wave?.offset === 'number' ? { offset: stem.offset, waveOffset: stem.wave.offset } : null;
    })()`, 'vocals roll stem aligned');
    assert.equal(vocalRollStem?.offset, 0, 'vocals roll stem aligns with the take timeline');
    assert.equal(vocalRollStem?.waveOffset, 0, 'vocals roll waveform aligns with the take timeline');
    await clickTab('generate');
    await waitFor('document.querySelector(".takes-deck")', 'takes deck back');

    // Same part, a zero-lead take and a take edited from a lead-in take.
    await clickTake('Vocals Zero');
    await assertSingle('vocals zero-lead', { lead: 0, note: 77 / 384, seconds: 8 });
    await clickTake('Vocals Edit 1');
    await assertSingle('vocals edited lead-in take', { lead: 2, note: 845 / 384, seconds: 10 });
    // Switching away and back to a cached padded take is immediate and not re-read.
    await clickTake('Vocals Lead 2');
    await assertSingle('vocals lead take again', { lead: 2, note: 845 / 384, seconds: 10 });
    reads = await evaluate('window.__readCalls.slice()');
    assert.equal(reads.filter((p) => p === 'cache:edited_v_lead2').length, 1, 'edited padded take read once');
    assert.equal(reads.filter((p) => p === 'cache:v_lead2').length, 1, 'cached lead take not re-read on switch back');

    // A part take whose padded cache is missing shows the error and stops the
    // previous take's audio; picking a good take again recovers.
    await clickPlayPause();
    await waitFor('window.__highway.engine.running', 'vocals playing before missing cache');
    await clickTake('Vocals Missing Cache');
    await waitFor('document.querySelector(".preview-audio-error")', 'missing padded cache error on part take');
    assert.equal(await evaluate('window.__highway?.engine?.running ?? false'), false, 'missing part cache stops previous audio');
    await clickTake('Vocals Lead 2');
    await assertSingle('vocals lead take after missing cache', { lead: 2, note: 845 / 384, seconds: 10 });

    // A take choreographed with lead-in silence but no analysis audio path
    // must not silently play the unpadded source either: same hard error.
    await clickPlayPause();
    await waitFor('window.__highway.engine.running', 'vocals playing before no-path take');
    await clickTake('Vocals No Path');
    await waitFor('document.querySelector(".preview-audio-error")', 'lead-in take without analysis path shows missing-cache error');
    assert.match(await evaluate('document.querySelector(".preview-audio-error").textContent'), /padded audio cache is missing/);
    assert.equal(await evaluate('window.__highway?.engine?.running ?? false'), false, 'no-path lead-in take stops previous audio');
    const noPathProject = await fiberProject('.gen-preview-card');
    assert.match(noPathProject?.error || '', /padded audio cache is missing/, 'no-path lead-in take reports the missing padded audio error');
    await clickTake('Vocals Lead 2');
    await assertSingle('vocals lead take after no-path take', { lead: 2, note: 845 / 384, seconds: 10 });

    // Streamed (long/large) padded take uses the URL path, not a decoded buffer.
    await clickTake('Vocals Stream 3');
    await assertSingle('vocals streamed lead 3s', { lead: 3, note: 1229 / 384, seconds: 11, stream: true });
    const urlCalls = await evaluate('window.__urlCalls.slice()');
    assert.ok(urlCalls.includes('cache:v_stream3'), 'streamed take asked for its cache URL');
    assert.equal((await evaluate("window.__readCalls.includes('cache:v_stream3')")), false, 'streamed take did not read whole bytes');

    // Stems on the stage follow the active take's lead-in (separation + take).
    await clickTake('Vocals Lead 2');
    await waitFor('document.querySelector("[data-stem=vocals]")', 'stem chips shown');
    await evaluate(`document.querySelectorAll("[data-stem=vocals]").forEach((button) => { if (!button.disabled && !button.classList.contains("on")) button.click(); })`);
    const stemKey2 = await waitFor(`(() => {
      const keyNow = window.__highway?.engine?.stream?.key || '';
      return keyNow.endsWith('tables:2000|vocals|2|2') ? keyNow : '';
    })()`, 'vocals stem stream with take lead 2', 15000);
    assert.match(stemKey2, /tables:2000\|vocals\|2\|2$/, `stem stream uses the take/separation lead-in (${stemKey2})`);
    await clickTake('Vocals Zero');
    await assertSingle('vocals zero with stem picked', { lead: 0, note: 77 / 384, seconds: 8 });
    const stemKey0 = await waitFor(`(() => {
      const keyNow = window.__highway?.engine?.stream?.key || '';
      return keyNow.endsWith('tables:0|vocals|0|0') ? keyNow : '';
    })()`, 'stem stream follows zero-lead take');
    assert.match(stemKey0, /tables:0\|vocals\|0\|0$/);
    // Turn the stem off again before the next part checks.
    await evaluate(`document.querySelectorAll("[data-stem=vocals]").forEach((button) => { if (button.classList.contains("on")) button.click(); })`);

    // Bass preview and its Edit tab (the bass roll uses the take's own lead).
    await clickPart('bass');
    await assertSingle('bass lead-in 2s', { lead: 2, note: 845 / 384, seconds: 10 });
    await clickTab('edit');
    await waitFor('document.querySelector(".piano-roll")', 'bass roll rendered');
    await assertSingle('bass edit stage', { lead: 2, note: 845 / 384, seconds: 10 });
    const bassEditorProject = await fiberProject('.piano-roll');
    assert.equal(bassEditorProject?.lead, 2, 'bass editor keeps the take lead-in');
    assert.ok(Math.abs((bassEditorProject?.trackNote0 ?? -1) - 845 / 384) < 0.02, 'bass editor track is padded');
    await clickTab('generate');
    await waitFor('document.querySelector(".takes-deck")', 'deck for bass');
    await clickTake('Bass Zero');
    await assertSingle('bass zero-lead', { lead: 0, note: 77 / 384, seconds: 8 });

    // Drums preview and its Edit tab.
    await clickPart('drums');
    await assertSingle('drums lead-in 2s', { lead: 2, note: 845 / 384, seconds: 10 });
    await clickTab('edit');
    await waitFor('document.querySelector(".drum-roll-editor")', 'drum roll rendered');
    await assertSingle('drums edit stage', { lead: 2, note: 845 / 384, seconds: 10 });
    const drumEditorProject = await fiberProject('.drum-roll-editor');
    assert.equal(drumEditorProject?.lead, 2, 'drums editor keeps the take lead-in');
    await clickTab('generate');
    await waitFor('document.querySelector(".takes-deck")', 'deck for drums');
    await clickTake('Drums Zero');
    await assertSingle('drums zero-lead', { lead: 0, note: 77 / 384, seconds: 8 });

    // Guitar with lead-in, and its Edit tab (draft preserves meta too).
    await clickPart('guitar');
    await assertSingle('guitar zero-lead back', { lead: 0, note: 77 / 384, seconds: 8 });
    await clickTake('Guitar Lead 2');
    await assertSingle('guitar lead-in 2s', { lead: 2, note: 845 / 384, seconds: 10 });
    await clickTab('edit');
    await waitFor('document.querySelector(".piano-roll")', 'guitar roll rendered');
    await assertSingle('guitar edit stage', { lead: 2, note: 845 / 384, seconds: 10 });
    await clickTab('generate');
    await waitFor('document.querySelector(".takes-deck")', 'guitar deck');

    // Compare: one shared audio with the longest lead-in and per-lane offsets.
    await clickPart('guitar');
    const checkTake = async (name) => {
      await waitFor(`[...document.querySelectorAll('.take-card')].some((card) => card.textContent.includes(${JSON.stringify(name)}))`, `compare take ${name}`);
      await evaluate(`(() => {
        const card = [...document.querySelectorAll('.take-card')].find((item) => item.textContent.includes(${JSON.stringify(name)}));
        const box = card.querySelector('.take-check input');
        if (!box.checked) box.click();
      })()`);
    };
    await checkTake('Guitar Zero');
    await clickPart('vocals');
    await clickTake('Vocals Lead 2');
    await checkTake('Vocals Lead 2');
    await waitFor('document.querySelector(".joined-compare-shell")', 'compare stage opened');
    await waitFor(`(() => {
      const node = document.querySelector('.joined-compare-shell');
      if (!node) return false;
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let f = node[key];
      while (f && !(f.memoizedProps && 'charts' in f.memoizedProps)) f = f.return;
      const p = f?.memoizedProps;
      return Boolean(p && p.charts.length === 2 && p.audioBuffer);
    })()`, 'compare props ready');
    const compare = await joinProps();
    assert.equal(compare.hasBuffer, true, 'compare mounts one shared buffer');
    assert.equal(compare.bufferBytes, wavBytesFor(10), 'compare uses the longest lead-in padded audio');
    assert.equal(compare.videoOffset, 2, 'compare video offset is the longest lead-in');
    const zero = compare.charts.find((chart) => chart.id === 'g_zero');
    const lead = compare.charts.find((chart) => chart.id === 'v_lead2');
    assert.equal(zero?.offset, 2, 'shorter-lead lane is offset by the lead-in difference');
    assert.equal(lead?.offset, 0, 'longest-lead lane has no compare offset');
    assert.ok(Math.abs((zero?.note0 ?? 0) - 77 / 384) < 0.02);
    assert.ok(Math.abs((lead?.note0 ?? 0) - 845 / 384) < 0.02);
    // Pure compare/active-take resolution checks (same source of truth).
    const resolved = await evaluate(`(() => {
      const versions = window.__fixture.versions;
      const source = new ArrayBuffer(8);
      const noPath = window.resolveSource({ meta: { leadInSilenceMs: 2000 } }, { path: '', buffer: null, stream: false }, source);
      const blankPath = window.resolveSource({ meta: { leadInSilenceMs: 2000, analysisAudioPath: '   ' } }, { path: '', buffer: null, stream: false }, source);
      const stalePath = window.resolveSource(
        { meta: { leadInSilenceMs: 0, analysisAudioPath: 'cache:old' } },
        { path: 'cache:old', buffer: new ArrayBuffer(20), stream: false },
        source
      );
      const unsupportedPathType = window.resolveSource(
        { meta: { leadInSilenceMs: 2000, analysisAudioPath: { path: 'cache:x' } } },
        { path: '', buffer: null, stream: false },
        source
      );
      return {
        longest: window.pickCompare([versions[0], { id: 'v_lead2', meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } }]),
        part: window.pickPart('vocals', { id: 'v_zero', meta: {} }, versions[0]),
        guitar: window.pickPart('guitar', { id: 'v_zero', meta: {} }, versions[0]),
        source: window.resolveSource({ meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } }, { path: 'cache:v_lead2', buffer: new ArrayBuffer(12), stream: false }, source).audioLeadInSeconds,
        noDouble: window.resolveSource({ meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } }, { path: 'cache:v_lead2', buffer: new ArrayBuffer(12), stream: false }, source).audioBuffer.byteLength,
        unpadded: window.resolveSource({ meta: { leadInSilenceMs: 0 } }, { path: '', buffer: null, stream: false }, source).audioLeadInSeconds,
        importedLead: window.resolveSource({ id: 'imported', source: 'imported-chart', meta: {} }, { path: '', buffer: null, stream: false }, source).audioLeadInSeconds,
        noPath: { buffer: noPath.audioBuffer, url: noPath.audioUrl, missing: noPath.missingPaddedAudio === true },
        blankPath: { buffer: blankPath.audioBuffer, missing: blankPath.missingPaddedAudio === true },
        unsupportedPath: { buffer: unsupportedPathType.audioBuffer, missing: unsupportedPathType.missingPaddedAudio === true },
        stalePath: { sameSource: stalePath.audioBuffer === source, lead: stalePath.audioLeadInSeconds, missing: stalePath.missingPaddedAudio === true },
        tiedPathFirst: window.pickCompare([
          { id: 'v_nopath', meta: { leadInSilenceMs: 2000 } },
          { id: 'v_valid', meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } },
        ]),
        tiedPathLast: window.pickCompare([
          { id: 'v_nopath', meta: { leadInSilenceMs: 2000 } },
          { id: 'v_valid', meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } },
          { id: 'v_nopath2', meta: { leadInSilenceMs: 2000 } },
        ]),
        tiedPathFirstValid: window.pickCompare([
          { id: 'v_valid', meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } },
          { id: 'v_nopath', meta: { leadInSilenceMs: 2000 } },
        ]),
        longestMissing: window.pickCompare([
          versions[0],
          { id: 'g_lead3_nopath', meta: { leadInSilenceMs: 3000 } },
          { id: 'v_lead2', meta: { leadInSilenceMs: 2000, analysisAudioPath: 'cache:v_lead2' } },
        ]),
        guitarId: window.__fixture.versions[0].id,
      };
    })()`);
    assert.equal(resolved.longest, 'v_lead2', 'compare chooses the longest lead-in');
    assert.equal(resolved.part, 'v_zero', 'single part preview chooses the part take');
    assert.equal(resolved.guitar, resolved.guitarId, 'single guitar preview chooses the guitar take');
    assert.equal(resolved.source, 2, 'padded audio reports its baked-in lead-in');
    assert.equal(resolved.noDouble, 12, 'audio buffer is mounted as-is (no second padding)');
    assert.equal(resolved.unpadded, 0, 'unpadded audio reports no lead-in');
    assert.equal(resolved.importedLead, 0, 'an unpadded imported take reports no lead-in');
    assert.equal(resolved.noPath.buffer, null, 'lead-in take with no analysis path never falls back to source audio');
    assert.equal(resolved.noPath.url, null, 'lead-in take with no analysis path mounts no source URL');
    assert.equal(resolved.noPath.missing, true, 'lead-in take with no analysis path is marked missing');
    assert.equal(resolved.blankPath.buffer, null, 'blank analysis path is not usable');
    assert.equal(resolved.blankPath.missing, true, 'blank analysis path is marked missing');
    assert.equal(resolved.unsupportedPath.buffer, null, 'non-string analysis path is not usable');
    assert.equal(resolved.unsupportedPath.missing, true, 'non-string analysis path is marked missing');
    assert.equal(resolved.stalePath.sameSource, true, 'zero-lead take plays source even with a stale analysis path');
    assert.equal(resolved.stalePath.lead, 0);
    assert.equal(resolved.stalePath.missing, false);
    assert.equal(resolved.tiedPathFirst, 'v_valid', 'compare tied longest-lead takes prefer the valid padded path');
    assert.equal(resolved.tiedPathLast, 'v_valid', 'compare tied longest-lead takes pick a valid path not first missing');
    assert.equal(resolved.tiedPathFirstValid, 'v_valid', 'compare keeps the first tied valid padded path');
    assert.equal(resolved.longestMissing, 'g_lead3_nopath', 'compare does not downgrade to a shorter-lead padded take');

    // Exported/reimported project: padding is baked into the source audio and
    // the restored take's source transform resets to zero, so preview plays
    // the source as-is with no second padding and no missing-cache error.
    const { buildProjectFile, parseProjectFile, restoreProject } = await import('../shared/projectFile.js');
    const exportChart = '[Song]\n{\n Resolution = 192\n}\n[SyncTrack]\n{\n 0 = B 120000\n}\n[ExpertSingle]\n{\n 845 = N 0 0\n}\n';
    const exportRecord = {
      schemaVersion: 2, id: 'export_song', source: 'generated', status: 'charted', createdAt: 1, updatedAt: 1,
      meta: { title: 'Export Fixture', artist: 'Test', durationSec: 10, noteCount: 1 },
      settings: { difficulty: 'expert', activeVersionId: 'g_lead2' },
      chart: { text: exportChart },
      arrangements: [],
      versions: [{
        id: 'g_lead2', name: 'Guitar Lead 2', source: 'generated', status: 'charted', createdAt: 1, updatedAt: 1,
        settings: { difficulty: 'expert', model: 'Fretformer 3' },
        meta: { noteCount: 1, durationSec: 10, leadInSilenceMs: 2000, sourceVariantKey: 'lead-in:2000', sourceVariantLabel: '+2s lead-in', analysisAudioPath: '/tmp/local-cache/padded.wav', analysisAudioSha256: 'hash' },
        provenance: { sourceTransform: { kind: 'lead-in-silence', leadInSilenceSeconds: 2, leadInSilenceMs: 2000, key: 'lead-in:2000', label: '+2s lead-in' } },
        chart: { text: exportChart },
      }],
      parts: {},
    };
    const projectFileText = await buildProjectFile(exportRecord, { chartText: exportChart, version: exportRecord.versions[0] });
    const parsedFile = parseProjectFile(projectFileText);
    assert.ok(parsedFile, 'exported project file parses');
    assert.equal(parsedFile.leadInSilenceMs, 2000, 'export records the take lead-in in its audio');
    const restored = await restoreProject(parsedFile, exportChart);
    const restoredVersion = restored.project.versions[0];
    assert.equal(restoredVersion.meta.leadInSilenceMs, 0, 'restored take resets lead-in to zero');
    assert.equal(restoredVersion.provenance.sourceTransform.leadInSilenceMs, 0, 'restored source transform resets to original');
    assert.equal(restoredVersion.meta.analysisAudioPath, undefined, 'restored take has no machine-local padded cache path');
    const restoredSource = await evaluate(`(() => {
      const source = new ArrayBuffer(40);
      const take = ${JSON.stringify(restoredVersion)};
      const got = window.resolveSource(take, { path: '', buffer: null, stream: false }, source);
      return { sameSource: got.audioBuffer === source, lead: got.audioLeadInSeconds, videoOffset: got.activeVideoOffset, missing: got.missingPaddedAudio === true };
    })()`);
    assert.equal(restoredSource.sameSource, true, 'reimported take mounts already-padded source audio as-is');
    assert.equal(restoredSource.lead, 0, 'reimported take mounts no extra lead-in');
    assert.equal(restoredSource.videoOffset, 0, 'reimported take shifts no video');
    assert.equal(restoredSource.missing, false, 'reimported take shows no missing-cache error');

    // Compare tied longest-lead takes in the UI: the valid padded path wins
    // even when the missing-path take comes first in selection.
    await evaluate('window.unmount(); true;');
    await evaluate('window.mount(window.__fixture); true;');
    await waitFor('document.querySelector(".single-preview .transport-btn:not(:disabled)")', 'guitar ready for tied compare');
    await checkTake('Guitar No Path 3');
    await checkTake('Guitar Lead 3');
    await waitFor('document.querySelector(".joined-compare-shell")', 'tied compare opened with valid padded take');
    await waitFor(`(() => {
      const node = document.querySelector('.joined-compare-shell');
      if (!node) return false;
      const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      let f = node[key];
      while (f && !(f.memoizedProps && 'charts' in f.memoizedProps)) f = f.return;
      const p = f?.memoizedProps;
      return Boolean(p && p.charts.length === 2 && p.audioBuffer && p.audioBuffer.byteLength === ${wavBytesFor(11)});
    })()`, 'tied compare prefers valid padded cache');
    assert.equal(await evaluate('Boolean(document.querySelector(".preview-audio-error"))'), false, 'tied compare with one valid path shows no error');
    const tiedCompare = await joinProps();
    assert.equal(tiedCompare.bufferBytes, wavBytesFor(11), 'tied compare mounts the valid 3s-lead padded audio');
    assert.equal(tiedCompare.videoOffset, 3, 'tied compare uses the longest lead-in offset');

    // Compare whose longest-lead takes have no usable path must show the
    // missing-cache error instead of silently comparing against the source.
    await evaluate('window.unmount(); true;');
    await evaluate('window.mount(window.__fixture); true;');
    await waitFor('document.querySelector(".single-preview .transport-btn:not(:disabled)")', 'guitar ready for missing-path compare');
    await checkTake('Guitar Zero');
    await checkTake('Guitar No Path 3');
    await waitFor('document.querySelector(".preview-audio-error")', 'compare without any usable longest padded path shows missing-cache error');
    assert.match(await evaluate('document.querySelector(".preview-audio-error").textContent'), /padded audio cache is missing/);
    assert.equal(await evaluate('Boolean(document.querySelector(".joined-compare-shell"))'), false, 'unusable compare does not mount unpadded audio');

    // Reimported fixture in the UI: already-padded 10s source plays with zero
    // lead-in and no error (not 12s, no double padding).
    await evaluate(`(async () => {
      const fixture = await window.buildRestoredFixture(${JSON.stringify(restored.project)}, ${JSON.stringify(restored.activeVersionId)}, 10);
      window.mount(fixture);
      return true;
    })()`);
    await waitFor('document.querySelector(".single-preview .transport-btn:not(:disabled)")', 'restored fixture preview ready');
    await assertSingle('restored padded source', { lead: 0, note: 845 / 384, seconds: 10 });

    // Song/media scoping for the preview cache and loaded state: a song swap
    // starts fresh (even when a padded cache path is reused), stale async
    // reads can't overwrite the new song, same-song rerenders/edits reuse the
    // cache, media replacement and clear release/reload it, and errors don't
    // leak across songs.
    await evaluate('window.unmount(); window.__bridgePlatform = "linux"; window.rebuildBridge();');
    await evaluate(`(async () => {
      window.__readCalls = []; window.__urlCalls = []; window.__readHooks = {};
      window.__songA = await window.buildSwapFixture({ id: 'swap_a', sourceSeconds: 8, analysisPath: 'cache:swap_audio', analysisSeconds: 10, leadInMs: 2000, tick: 845 });
      let releaseSlow;
      const wait = new Promise((resolve) => { releaseSlow = resolve; });
      window.__releaseSlowSwapRead = releaseSlow;
      window.__readHooks['cache:swap_audio'] = [{ wait, data: window.__makeAudio(10) }];
      window.mount(window.__songA);
      return true;
    })()`);
    await waitFor("window.__readCalls.includes('cache:swap_audio')", 'song A preview read started');
    await evaluate(`(async () => {
      window.__songB = await window.buildSwapFixture({ id: 'swap_b', sourceSeconds: 9, analysisPath: 'cache:swap_audio', analysisSeconds: 12, leadInMs: 2000, tick: 845 });
      window.mount(window.__songB);
      return true;
    })()`);
    await assertSingle('song B padded cache', { lead: 2, note: 845 / 384, seconds: 12 });
    let swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 2, 'new song reads its own padded cache even at the same path');
    // Let song A's slow read land after song B is already mounted.
    await evaluate(`new Promise((resolve) => { window.__releaseSlowSwapRead(); setTimeout(resolve, 60); })`);
    await assertSingle('song B after stale resolve', { lead: 2, note: 845 / 384, seconds: 12 });
    swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 2, 'stale song A read does not overwrite song B');
    // An ordinary rerender / refreshed same-song object keeps its cache.
    await evaluate(`window.mount({ ...window.__songB }); true;`);
    await assertSingle('song B after rerender', { lead: 2, note: 845 / 384, seconds: 12 });
    swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 2, 'ordinary rerender keeps the same-song preview cache');
    // Returning to song A must not reuse song B's cached buffer at the same path.
    await evaluate(`window.__cacheFiles['cache:swap_audio'] = window.__makeAudio(10); window.mount(window.__songA); true;`);
    await assertSingle('song A after returning', { lead: 2, note: 845 / 384, seconds: 10 });
    swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 3, 'switching songs releases the old cache and rereads');
    // Replacing the source media on the same song clears and reloads too.
    await evaluate(`window.__cacheFiles['cache:swap_audio'] = window.__makeAudio(13);
      window.__songAReplaced = { ...window.__songA, audioBuffer: window.__makeAudio(9), audioUrl: 'blob:replacement-source' };
      window.mount(window.__songAReplaced); true;`);
    await assertSingle('same song replaced media', { lead: 2, note: 845 / 384, seconds: 13 });
    swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 4, 'source replacement clears and reloads the preview cache');
    // Clearing the project releases the preview; loading a song again rereads.
    await evaluate('window.mount(null); true;');
    await waitFor('!document.querySelector(".single-preview")', 'cleared project has no preview');
    await evaluate(`window.__cacheFiles['cache:swap_audio'] = window.__makeAudio(14); window.mount(window.__songB); true;`);
    await assertSingle('song B after clear', { lead: 2, note: 845 / 384, seconds: 14 });
    swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 5, 'clearing releases the preview cache');
    // A missing-cache error on one song does not stay on the next song.
    await evaluate(`(async () => {
      window.__songD = await window.buildSwapFixture({ id: 'swap_d', sourceSeconds: 8, analysisPath: 'cache:missing_swap', leadInMs: 2000, tick: 845 });
      window.mount(window.__songD);
      return true;
    })()`);
    await waitFor('document.querySelector(".preview-audio-error")', 'missing cache error on song D');
    await evaluate(`window.mount(window.__songB); true;`);
    await waitFor('!document.querySelector(".preview-audio-error")', 'song swap clears the previous missing-cache error');
    await assertSingle('song B after error song', { lead: 2, note: 845 / 384, seconds: 14 });
    swapReads = await evaluate("window.__readCalls.filter((p) => p === 'cache:swap_audio').length");
    assert.equal(swapReads, 6, 'song swap after error reloads the new song cache');

    // Browser-mode bridge (no cache URL path): the same lead-in works through
    // the buffered cache read.
    await evaluate(`window.unmount(); window.__bridgePlatform = 'web'; window.rebuildBridge();`);
    await evaluate(`window.mount(window.__fixture)`);
    await waitFor('document.querySelector(".single-preview .transport-btn:not(:disabled)")', 'web guitar ready');
    await assertSingle('web guitar zero', { lead: 0, note: 77 / 384, seconds: 8 });
    await clickPart('vocals');
    await assertSingle('web vocals lead', { lead: 2, note: 845 / 384, seconds: 10 });

    console.log('Preview/editor lead-in regressions (vocals, bass, drums, guitar, edits, compare, streams, stems, browser bridge) passed');
  } finally {
    win?.destroy();
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((error) => console.warn(`[cleanup] ${error.message}`));
  }
}

app.whenReady().then(main).then(() => app.exit(0)).catch((error) => {
  console.error(error);
  app.exit(1);
});
