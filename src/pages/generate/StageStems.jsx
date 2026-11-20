import { useEffect, useMemo, useRef, useState } from "react";
import { msg, t } from "../../i18n/index.js";
import { MIX_GRAPH_COLOR } from "../../data/notePalette.js";
import { generatorStemSetId } from "../../services/projectRun.js";
import { STEM_FRAME_SECONDS } from "../../highway/stemGraph.js";
import { stemStyleFor, useStemStyles } from "../../highway/stemStyle.js";
import { decodeSongPcm } from "./stemLivePlayer.js";
import { createStemStream, STREAM_RATE } from "./stemStream.js";
import { loadStemMelGraphs } from "./stemMelGraphs.js";
import { stemLookGraph, stemLookLevels, stemLookWave, stemLookWaveNow } from "./stemLook.js";
import { stemCombo, stemParts, stemRowsFor } from "./stemSets.js";
import { separationLeadInSeconds } from "./useGenerateProject.js";
import StemIcon from "../../highway/StemIcon.jsx";
import { I } from "../../icons.jsx";

// The stems on the highway's stage: pick one and the board plays it and lays
// it under the notes, so a note can be lined up with what it plays. Shift-
// click adds a stem to the ones picked, as on the Separation stage. Picking
// the lit one again goes back to the song with nothing drawn.

// Styles drawn from the stem's waveform; the others need only its graph.
const WAVE_STYLES = new Set(["wave", "bars", "finebars"]);

// The stem heard live from the song (stemStream.js), on the take's timeline:
// the take's audio has `takeLead` seconds in front where the separation has
// `separationLead`. What GameEngine.setStream plays.
function liveStem({ key, song, powers, stem, separationLead, takeLead }) {
  const leadIn = Math.round(separationLead * STREAM_RATE);
  const shift = Math.round((takeLead - separationLead) * STREAM_RATE);
  const heard = stemParts(stem);
  return {
    key,
    rate: STREAM_RATE,
    open(start) {
      const inner = createStemStream({ song, leadIn, powers, heard, start: Math.max(0, start - shift) });
      let silence = Math.max(0, shift - start);
      return {
        total: inner.total + shift,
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

  // The tables' powers on this thread, for the stem heard live. A view that
  // only draws the pick doesn't need them.
  const [powers, setPowers] = useState(null);
  useEffect(() => {
    setPowers(null);
    if (!tablesPath || !enabled || !wantAudio) return undefined;
    let cancelled = false;
    loadStemMelGraphs(tablesPath, rows, MIX_GRAPH_COLOR)
      .then((graphs) => { if (!cancelled) setPowers({ path: tablesPath, powers: graphs.powers }); })
      .catch((err) => {
        console.warn("[stage stems] Stem tables unavailable:", err);
        if (!cancelled) project.noteTablesGone?.(artifact, stemSetId);
      });
    return () => { cancelled = true; };
  }, [tablesPath, stemSetId, enabled, wantAudio]);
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
  }, [lookKey, project.songBytes]);

  // What's heard plays live from the song through the stem's mask, so a pick
  // starts at once; the song's decode is the only wait, and it starts with
  // the tables.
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
  const streamKey = picked && picked !== "mix" ? `${tablesPath}|${picked}|${takeLead}|${separationLead}` : "";
  const audioStream = useMemo(
    () => (streamKey && song && tablePowers ? liveStem({ key: streamKey, song, powers: tablePowers, stem: picked, separationLead, takeLead }) : null),
    [streamKey, song, tablePowers]
  );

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
    ready: Boolean(tablePowers),
    available: Boolean(tablesPath),
    picked,
    loading: wantAudio && streamKey && !audioStream ? picked : "",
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

// Looks being compared (dev): "quiet" text column, "icons" column, "menu".
let stemsLook = (() => {
  try { return localStorage.getItem("stage.stemsLook") || "pill"; } catch { return "pill"; }
})();
const lookListeners = new Set();
if (typeof window !== "undefined") {
  window.__setStemsLook = (look) => {
    stemsLook = look;
    try { localStorage.setItem("stage.stemsLook", look); } catch { /* unavailable */ }
    lookListeners.forEach((listener) => listener(look));
  };
}
function useStemsLook() {
  const [look, setLook] = useState(stemsLook);
  useEffect(() => {
    lookListeners.add(setLook);
    return () => lookListeners.delete(setLook);
  }, []);
  return look;
}

// The stems, on the stage's right edge. The picked one's meter follows its
// stem at the playhead.
export function StageStemChips({ stems, highwayRef, inline = false }) {
  const { rows, picked, loading, levels, offset, ready, available } = stems;
  const pickedIds = picked === "mix" ? ["mix"] : stemParts(picked);
  const all = [{ id: "mix", label: msg("Mix"), color: MIX_GRAPH_COLOR }, ...rows];
  const rootRef = useRef(null);
  const look = useStemsLook();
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
  useEffect(() => {
    if (!open) return undefined;
    const away = (event) => { if (!rootRef.current?.contains(event.target)) setOpen(false); };
    const key = (event) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const off = !available || !ready;
  const titleFor = (row, on, missing) =>
    off || missing
      ? undefined
      : on
        ? t("Back to the song")
        : row.id === "mix"
          ? t("Show the whole song on the highway")
          : t("Hear {stem} and show it on the highway. Shift-click to add it.", { stem: t(row.label) });

  const iconic = look === "icons" || look === "pill" || look === "iconmenu";
  const chip = (row) => {
    const on = pickedIds.includes(row.id);
    const missing = ready && levels && !levels[row.id];
    return (
      <button
        key={row.id}
        type="button"
        data-stem={row.id}
        className={"stage-stem" + (on ? " on" : "") + (look === "pill" && !pickedIds.length && row.id === "mix" ? " is-rest" : "")}
        style={{ "--stem": row.color }}
        disabled={off || missing}
        aria-pressed={on}
        aria-label={iconic && look !== "iconmenu" ? t(row.label) : undefined}
        onClick={(e) => {
          stems.pick(row.id, e.shiftKey);
          if (!e.shiftKey) setOpen(false);
        }}
        title={iconic && look !== "iconmenu" && !(off || missing) ? `${t(row.label)}: ${titleFor(row, on, missing)}` : titleFor(row, on, missing)}
      >
        <span className="stage-stem-meter" aria-hidden="true" />
        {iconic
          ? <StemIcon id={row.id} />
          : loading && on && row.id !== "mix" ? <span className="cta-spinner" aria-hidden="true" /> : <span className="stage-stem-swatch" aria-hidden="true" />}
        <span className="stage-stem-name">{t(row.label)}</span>
        {iconic && loading && on && row.id !== "mix" && <span className="cta-spinner" aria-hidden="true" />}
      </button>
    );
  };

  if (look === "menu" || look === "iconmenu") {
    const first = all.find((row) => row.id === pickedIds[0]);
    const label = !first ? t("Stems") : pickedIds.length > 1 ? pickedIds.map((id) => t(all.find((row) => row.id === id)?.label || id)).join(" + ") : t(first.label);
    return (
      <div className={"stage-stems look-menu" + (look === "iconmenu" ? " look-iconmenu" : "") + (off ? " is-off" : "") + (open ? " is-open" : "")} ref={rootRef} title={!available ? t("Separate this song to hear its stems here") : undefined}>
        <button
          type="button"
          className={"stage-stems-current" + (first ? " on" : "")}
          data-stem={first?.id || "mix"}
          style={{ "--stem": pickedIds.length > 1 ? "#b58cff" : first?.color || MIX_GRAPH_COLOR }}
          disabled={off}
          aria-expanded={open}
          aria-haspopup="true"
          onClick={() => setOpen((value) => !value)}
          title={off ? undefined : t("Hear one stem and show it on the highway")}
        >
          <span className="stage-stem-meter" aria-hidden="true" />
          {loading ? <span className="cta-spinner" aria-hidden="true" /> : look === "iconmenu" ? <StemIcon id={pickedIds.length === 1 ? first.id : "mix"} /> : <span className="stage-stem-swatch" aria-hidden="true" />}
          <span className="stage-stem-name">{label}</span>
          <I.chev className="stage-stems-chev" aria-hidden="true" />
        </button>
        {open && <div className="stage-stems-menu" role="group" aria-label={t("Stems")}>{all.map(chip)}</div>}
      </div>
    );
  }

  return (
    <div
      className={"stage-stems look-" + look + (inline ? " is-inline" : "") + (off ? " is-off" : "") + (open ? " is-open" : "")}
      role="group"
      aria-label={t("Stems")}
      ref={rootRef}
      title={!available ? t("Separate this song to hear its stems here") : undefined}
    >
      {look === "pill" && <button type="button" className="stage-stems-label" disabled={off} aria-expanded={open} onClick={() => setOpen((value) => !value)}>{pickedIds.length ? pickedIds.map((id) => t(all.find((row) => row.id === id)?.label || id)).join(" + ") : t("Song")}</button>}
      {all.map(chip)}
    </div>
  );
}
