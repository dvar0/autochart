import { useEffect, useMemo, useRef, useState } from "react";
import { msg, t } from "../../i18n/index.js";
import useDismiss from "../../hooks/useDismiss.js";
import { MIX_GRAPH_COLOR } from "../../data/notePalette.js";
import { generatorStemSetId } from "../../services/projectRun.js";
import { STEM_FRAME_SECONDS } from "../../highway/stemGraph.js";
import { stemStyleFor, useStemStyles, WAVE_STYLES } from "../../highway/stemStyle.js";
import { decodeSongPcm } from "./stemLivePlayer.js";
import { createStemStream, STREAM_RATE } from "./stemStream.js";
import { createWindowedSong } from "./windowedSong.js";
import { canDecodeAudioWindows, cancelAudioWindows, decodeAudioWindow } from "../../services/audioWindows.js";
import { loadStemPowers } from "./stemMelGraphs.js";
import { GAINS_SUPERSEDED, stemLookGains, stemLookGraph, stemLookLevels, stemLookWave, stemLookWaveNow } from "./stemLook.js";
import { stemCombo, stemParts, stemRowsFor } from "./stemSets.js";
import { separationLeadInSeconds } from "./useGenerateProject.js";
import StemIcon from "../../highway/StemIcon.jsx";

// The stems on the highway's stage: pick one and the board plays it and lays
// it under the notes, so a note can be lined up with what it plays. Shift-
// click adds a stem to the ones picked, as on the Separation stage. Picking
// the lit one again goes back to the song with nothing drawn.

// The stem heard live from the song (stemStream.js), on the take's timeline:
// the take's audio has `takeLead` seconds in front where the separation has
// `separationLead`. What GameEngine.setStream plays. A short song passes
// `song` (the decoded whole) with `powers`; a streaming (long) song passes
// `source` (windowedSong.js, samples from decoded windows) with `gains` (the
// mask precomputed in the worker) and `durationSamples`.
function liveStem({ key, song, source, durationSamples, powers, gains, stem, separationLead, takeLead }) {
  const leadIn = Math.round(separationLead * STREAM_RATE);
  const shift = Math.round((takeLead - separationLead) * STREAM_RATE);
  const heard = stemParts(stem);
  const innerStart = (sample) => Math.max(0, sample - shift);
  return {
    key,
    rate: STREAM_RATE,
    // GameEngine asks before starting the voice: null when the window at
    // this sample is already decoded.
    readyAt(sample) {
      return source ? source.readyAt(innerStart(sample) - leadIn) : null;
    },
    open(start) {
      const inner = createStemStream({
        song,
        source,
        durationSamples,
        leadIn,
        powers,
        gains,
        heard,
        start: innerStart(start),
      });
      let silence = Math.max(0, shift - start);
      const opened = {
        total: inner.total + shift,
        ready: source ? inner.ready : undefined,
        get misses() {
          return inner.misses;
        },
        render(count) {
          if (!silence) return inner.render(count);
          const left = new Float32Array(count);
          const right = new Float32Array(count);
          const quiet = Math.min(silence, count);
          silence -= quiet;
          if (quiet < count) {
            const rest = inner.render(count - quiet);
            left.set(rest.left, quiet);
            right.set(rest.right, quiet);
          }
          return { left, right };
        },
      };
      return opened;
    },
  };
}

// takeLead: the lead-in baked into the audio the board plays; chartOffset:
// the chart's own Offset. Returns what the stage needs: the chips' rows, the
// graph for the highway and the audio to play (null: the song itself).
// audio: false for a view that only draws the pick (the piano roll): no
// meters. look: the stem drawn while nothing is picked (the vocals roll
// shows the voice).
export function useStageStems(project, { takeLead = 0, chartOffset = 0, enabled = true, audio: wantAudio = true, look = null } = {}) {
  const stemSetId = generatorStemSetId(project.partGenerator);
  const rows = stemRowsFor(stemSetId);
  // The separation the take lines up with: its own lead-in's, else the one
  // new charts use, else any.
  const separated = (project.separationLeadIns || []).filter((row) => row.separated);
  const separation =
    separated.find((row) => Math.abs((row.transform.leadInSilenceSeconds || 0) - takeLead) < 1e-3) ||
    separated.find((row) => row.current) ||
    separated[0] ||
    null;
  const artifact = separation?.artifact || null;
  const tablesPath = artifact?.stemSets?.[stemSetId]?.melTables?.path || "";
  const separationLead = separationLeadInSeconds(artifact);
  const picked = enabled && tablesPath ? project.stageStem : null;

  const rowIds = rows.map((row) => row.id);

  // The tables' powers on this thread, for the stem heard live. Live playback
  // also needs the song's decoded bytes, which a streaming (long) song never
  // has, so there is nothing to load then; otherwise they load only once a
  // stem is actually picked to be heard, not on open. A view that only draws
  // the pick doesn't need them.
  const [powers, setPowers] = useState(null);
  useEffect(() => {
    setPowers(null);
    if (!tablesPath || !enabled || !wantAudio || !project.songBytes || !picked || picked === "mix") return undefined;
    let cancelled = false;
    loadStemPowers(tablesPath, rowIds)
      .then((next) => { if (!cancelled) setPowers({ path: tablesPath, powers: next }); })
      .catch((err) => {
        console.warn("[stage stems] Stem tables unavailable:", err);
        if (!cancelled) project.noteTablesGone?.(artifact, stemSetId);
      });
    return () => { cancelled = true; };
  }, [tablesPath, stemSetId, enabled, wantAudio, picked, project.songBytes]);
  const tablePowers = powers?.path === tablesPath ? powers.powers : null;

  const [meters, setMeters] = useState({ path: "", levels: null });
  useEffect(() => {
    if (!tablesPath || !enabled || !wantAudio) return undefined;
    let cancelled = false;
    stemLookLevels(tablesPath, rowIds)
      .then((next) => { if (!cancelled) setMeters({ path: tablesPath, levels: next }); })
      .catch((err) => console.warn("[stage stems] No meters:", err));
    return () => { cancelled = true; };
  }, [tablesPath, stemSetId, enabled, wantAudio]);
  const levels = meters.path === tablesPath ? meters.levels : null;

  // What's drawn: the pick, else the view's own stem.
  const drawn = picked || (enabled && tablesPath && look && rows.some((row) => row.id === look) ? look : null);
  const pickedIds = useMemo(() => (!drawn ? [] : drawn === "mix" ? ["mix"] : stemParts(drawn)), [drawn]);

  // What's drawn: one pick's graph with its waveform, made in a worker
  // (stemLook.js). The last pick stays drawn until the new one is whole, so
  // the board never shows one stem in another's style or color; a style that
  // draws the waveform waits for it, the others show the graph at once.
  const styles = useStemStyles();
  // The drawn stem's style: switching it re-runs the effect below, so a
  // style that draws the waveform asks for it again (first in the queue).
  const styleKey = stemStyleFor(styles, pickedIds);
  const [shown, setShown] = useState(null); // { key, ids, graph, wave }
  const lookKey = drawn && tablesPath ? `${tablesPath}|${drawn}|${separationLead}` : "";
  useEffect(() => {
    if (!lookKey) {
      setShown(null);
      return undefined;
    }
    let cancelled = false;
    const ids = pickedIds;
    const color = ids.length === 1
      ? (ids[0] === "mix" ? MIX_GRAPH_COLOR : rows.find((row) => row.id === ids[0])?.color || MIX_GRAPH_COLOR)
      : "#b58cff";
    const songBytes = project.songBytes;
    const waveArgs = { path: tablesPath, rowIds, songBytes, leadInSeconds: separationLead };
    const waveNow = songBytes ? stemLookWaveNow({ ...waveArgs, stem: drawn }) : null;
    const wave = waveNow
      ? Promise.resolve(waveNow)
      : songBytes ? stemLookWave({ ...waveArgs, stem: drawn, urgent: true }) : Promise.reject(new Error("No song."));
    wave.catch((err) => console.warn("[stage stems] No waveform:", err));
    stemLookGraph(tablesPath, rowIds, ids, color).then((graph) => {
      if (cancelled) return;
      const show = (peaks) => { if (!cancelled) setShown({ key: lookKey, ids, graph, wave: peaks }); };
      if (waveNow || !WAVE_STYLES.has(stemStyleFor(styles, ids))) show(waveNow);
      if (!waveNow) wave.then(show, () => show(null));
    }, (err) => console.warn("[stage stems] No stem graph:", err));
    // Once one is picked, the others' waveforms are made too, so switching
    // between them later is instant.
    if (songBytes) {
      wave.finally(() => {
        for (const id of ["mix", ...rowIds]) {
          if (id !== drawn) stemLookWave({ ...waveArgs, stem: id }).catch(() => {});
        }
      }).catch(() => {});
    }
    return () => { cancelled = true; };
  }, [lookKey, project.songBytes, styleKey]);

  // What's heard plays live from the song through the stem's mask, so a pick
  // starts at once; the song's decode is the only wait, and it starts with
  // the tables. A streaming (long) song never has the song's bytes: its
  // windows are decoded by the main process on demand (audioWindows.js),
  // and its mask comes precomputed from the worker (stemLookGains), so the
  // full-resolution powers are never built for it.
  const [songPcm, setSongPcm] = useState({ bytes: null, pcm: null });
  useEffect(() => {
    if (!wantAudio || !enabled || !tablesPath || !project.songBytes) return undefined;
    let cancelled = false;
    decodeSongPcm(project.songBytes)
      .then((pcm) => { if (!cancelled) setSongPcm({ bytes: project.songBytes, pcm }); })
      .catch((err) => console.warn("[stage stems] Couldn't decode the song:", err));
    return () => { cancelled = true; };
  }, [wantAudio, enabled, tablesPath, project.songBytes]);
  const song = songPcm.bytes === project.songBytes ? songPcm.pcm : null;

  // The windowed song for a streaming take (desktop only): samples served
  // from decoded windows of the project's audio file.
  const audioSource = project.audioSource?.kind === "project-asset" ? project.audioSource : null;
  const windowKey = audioSource ? `${audioSource.projectId}|${audioSource.fileName}|${Math.round((project.audioDurationSeconds || 0) * STREAM_RATE)}` : "";
  const windowedSong = useMemo(() => {
    if (!windowKey || !canDecodeAudioWindows() || project.songBytes) return null; // a decoded song uses the whole arrays
    const source = audioSource;
    const durationSamples = Math.round((project.audioDurationSeconds || 0) * STREAM_RATE);
    if (!durationSamples) return null;
    return createWindowedSong({
      rate: STREAM_RATE,
      durationSamples: durationSamples + STREAM_RATE,
      chunkSeconds: 12,
      keepChunks: 6,
      decodeWindow: (start, count) => decodeAudioWindow(source, start / STREAM_RATE, count / STREAM_RATE)
        .then((buffer) => new Float32Array(buffer)),
      cancelWindows: (ranges) => cancelAudioWindows(source, ranges),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowKey]);

  // The picked combination's mask, precomputed in the worker (a long song
  // never holds its full powers on this thread).
  // The mask is tagged with the tables and stems it was made for: a stream
  // keyed by the new pick must never be built over the last pick's mask (the
  // engine keeps a stream whose key it already has).
  const gainKey = picked && picked !== "mix" ? `${tablesPath}|${stemParts(picked).join("+")}` : "";
  // A mask that can't be made ends the pick's wait (failed) instead of
  // leaving it loading; one superseded by another view's newer ask is asked
  // for again.
  const [gainSet, setGainSet] = useState({ key: "", gains: null, failed: false });
  useEffect(() => {
    if (!gainKey || !enabled || !wantAudio || !windowedSong) return undefined;
    let cancelled = false;
    const ask = (retried) => stemLookGains(tablesPath, rowIds, stemParts(picked), "stage")
      .then((next) => { if (!cancelled) setGainSet({ key: gainKey, gains: next, failed: false }); })
      .catch((err) => {
        if (cancelled) return;
        if (!retried && err?.message === GAINS_SUPERSEDED) { ask(true); return; }
        console.warn("[stage stems] No stem gains:", err);
        setGainSet({ key: gainKey, gains: null, failed: true });
      });
    ask(false);
    return () => { cancelled = true; };
  }, [gainKey, stemSetId, enabled, wantAudio, Boolean(windowedSong)]);
  const gains = gainKey && gainSet.key === gainKey ? gainSet.gains : null;
  const gainsFailed = Boolean(windowedSong && gainKey && gainSet.key === gainKey && gainSet.failed);

  const streamKey = picked && picked !== "mix" ? `${tablesPath}|${picked}|${takeLead}|${separationLead}` : "";
  const audioStream = useMemo(() => {
    if (!streamKey) return null;
    if (windowedSong && gains) {
      return liveStem({
        key: streamKey,
        source: windowedSong,
        durationSamples: Math.round((project.audioDurationSeconds || 0) * STREAM_RATE) + STREAM_RATE,
        gains,
        stem: picked,
        separationLead,
        takeLead,
      });
    }
    if (song && tablePowers) {
      return liveStem({ key: streamKey, song, powers: tablePowers, stem: picked, separationLead, takeLead });
    }
    return null;
  }, [streamKey, windowedSong, gains, song, tablePowers]);

  // A pick can only be heard where there are song samples to play through:
  // the decoded bytes (short songs) or decoded windows (streaming songs on
  // desktop). Elsewhere (the browser, which has no FFmpeg) the pick still
  // draws its graph but never claims to be loading.
  const canHear = Boolean(project.songBytes || windowedSong);

  // A stem frame's chart time: the take's audio runs chartOffset ahead of the
  // chart, and the separation has its own lead-in in place of the take's. The
  // waveform is on the separation's timeline too.
  const offset = chartOffset - takeLead + separationLead;
  const stemGraph = useMemo(
    () => (shown ? { graph: shown.graph, ids: shown.ids, offset, wave: shown.wave ? { ...shown.wave, offset } : null } : null),
    [shown, offset]
  );

  return {
    rows,
    // The chips open once the separation's tables exist (the meters come from
    // the worker); the powers for hearing a stem load with the pick itself.
    ready: Boolean(tablesPath),
    available: Boolean(tablesPath),
    picked,
    loading: wantAudio && streamKey && canHear && !audioStream && !gainsFailed ? picked : "",
    levels,
    offset,
    stemGraph,
    audioStream,
    pick: (id, shift) => {
      const heard = picked && picked !== "mix" ? stemParts(picked) : [];
      if (shift && id !== "mix" && heard.length) {
        const ids = heard.includes(id) ? heard.filter((item) => item !== id) : [...heard, id];
        project.setStageStem(ids.length ? stemCombo(ids, rows) : null);
        return;
      }
      project.setStageStem(picked === id ? null : id);
    },
  };
}

// The stems, on the stage's right edge. The picked one's meter follows its
// stem at the playhead.
export function StageStemChips({ stems, highwayRef, inline = false }) {
  const { rows, picked, loading, levels, offset, ready, available } = stems;
  const pickedIds = picked === "mix" ? ["mix"] : stemParts(picked);
  const all = [{ id: "mix", label: msg("Mix"), color: MIX_GRAPH_COLOR }, ...rows];
  const rootRef = useRef(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!levels) return undefined;
    let raf = 0;
    let lastFrame = null;
    let lastNode = null;
    let lastCount = 0;
    const shown = new WeakMap();
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const node = rootRef.current;
      const time = highwayRef.current?.getTime?.();
      if (!node || time == null) return;
      const f = Math.floor((time + offset) / STEM_FRAME_SECONDS);
      // Paused (or still in the same table frame), nothing has moved.
      const chips = node.querySelectorAll("[data-stem]");
      if (f === lastFrame && node === lastNode && chips.length === lastCount) return;
      lastFrame = f;
      lastNode = node;
      lastCount = chips.length;
      for (const chip of chips) {
        const level = levels[chip.dataset.stem];
        const v = (level && f >= 0 && f < level.length ? Math.max(level[f], f > 0 ? level[f - 1] * 0.9 : 0) : 0).toFixed(2);
        if (shown.get(chip) === v) continue;
        shown.set(chip, v);
        chip.style.setProperty("--lvl", v);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [levels, offset, highwayRef]);

  // The menu closes on a pick, outside, or Escape.
  useDismiss(open, rootRef, () => setOpen(false));

  const off = !available || !ready;
  const titleFor = (row, on) =>
    on
      ? t("Back to the song")
      : row.id === "mix"
        ? t("Show the whole song on the highway")
        : t("Hear {stem} and show it on the highway. Shift-click to add it.", { stem: t(row.label) });

  const chip = (row) => {
    const on = pickedIds.includes(row.id);
    const missing = ready && levels && !levels[row.id];
    return (
      <button
        key={row.id}
        type="button"
        data-stem={row.id}
        className={"stage-stem" + (on ? " on" : "") + (!pickedIds.length && row.id === "mix" ? " is-rest" : "")}
        style={{ "--stem": row.color }}
        disabled={off || missing}
        aria-pressed={on}
        aria-label={t(row.label)}
        onClick={(e) => {
          stems.pick(row.id, e.shiftKey);
          if (!e.shiftKey) setOpen(false);
        }}
        title={off || missing ? undefined : `${t(row.label)}: ${titleFor(row, on)}`}
      >
        <span className="stage-stem-meter" aria-hidden="true" />
        <StemIcon id={row.id} />
        <span className="stage-stem-name">{t(row.label)}</span>
        {loading && on && row.id !== "mix" && <span className="cta-spinner" aria-hidden="true" />}
      </button>
    );
  };

  return (
    <div
      className={"stage-stems" + (inline ? " is-inline" : "") + (off ? " is-off" : "") + (open ? " is-open" : "")}
      role="group"
      aria-label={t("Stems")}
      ref={rootRef}
      title={!available ? t("Separate this song to hear its stems here") : undefined}
    >
      <button type="button" className="stage-stems-label" disabled={off} aria-expanded={open} onClick={() => setOpen((value) => !value)}>{pickedIds.length ? pickedIds.map((id) => t(all.find((row) => row.id === id)?.label || id)).join(" + ") : t("Song")}</button>
      {all.map(chip)}
    </div>
  );
}
