import { useMemo, useState } from "react";
import { I } from "../../../icons.jsx";
import { t } from "../../../i18n/index.js";
import { parseLyrics, timedLyricLines } from "../../../lib/chart/lyrics.js";
import { parseChart } from "../../../lib/chart/parseChart.js";
import { versionLeadInMs } from "../../../../shared/projectFile.js";
import { FINAL_SLOT_ORDER } from "../../../services/finalChart.js";
import { canAlignLyrics } from "../../../services/generation.js";
import { timedLyricsTake } from "../../../services/runInput.js";
import { count } from "../../../services/usageCounts.js";
import { languageCode } from "../../../../shared/usageFields.js";
import WorkTabs from "../WorkTabs.jsx";
import { LyricsField } from "./LyricSets.jsx";

// The song's beat map, so a take made from lyrics sits on the same grid as
// its other takes and the Edit tab snaps to its beats: a vocals take's, else
// a guitar, drums or bass chart's. Only ones timed from the song's own start
// (no lead-in, no offset) fit as they are. Empty when there's none: 120 BPM.
function songBeatMap(project, parts) {
  for (const take of parts.vocals.takes) {
    const vocals = take.vocals;
    if (take.source === "imported-chart" || vocals?.source === "lyrics" || !vocals?.sync?.bpms?.length) continue;
    if (Number(vocals.offset) || versionLeadInMs(take)) continue;
    return { sync: vocals.sync, resolution: vocals.resolution };
  }
  const charted = [
    ...[...FINAL_SLOT_ORDER].reverse().map((difficulty) => project.finalSlotVersions?.[difficulty]),
    ...parts.drums.takes,
    ...parts.bass.takes,
    ...(project.candidateVersions || []),
  ];
  for (const take of charted) {
    const text = take?.chart?.text;
    if (!text || versionLeadInMs(take)) continue;
    try {
      const chart = parseChart(text);
      if (Number(chart.song.offset) || !chart.sync?.bpms?.length) continue;
      return { sync: chart.sync, resolution: chart.song.resolution };
    } catch {
      // A chart that doesn't read gives no beat map.
    }
  }
  return {};
}

// Why "Word by word" can't run: it listens with an installed vocals
// model, in the desktop app.
function matchedBlockedReason(project) {
  if (!canAlignLyrics()) return t("Desktop app only");
  const vocalsGenerator = project.partGenerators?.vocals;
  if (!vocalsGenerator || (vocalsGenerator.setup && !vocalsGenerator.setup.ready)) {
    return t("Needs Vocals Small or Large. Get it in Settings.");
  }
  return "";
}

// The vocals rail's Lyrics tab: a take from lyrics with times (LRCLIB's, or
// an .lrc). "Line by line" puts each line at its time, with no model; "Word
// by word" listens with a vocals model and starts each word where it is
// sung. The words have no pitch either way, so the games show them as lyrics
// with nothing to sing. The take lands in the deck like any other, and the
// Edit tab moves its words.
export default function LyricsTakeRail({ project, parts }) {
  const { lyrics, vocals } = parts;
  const picked = lyrics.picked;
  const timed = useMemo(() => {
    try {
      return Boolean(picked && parseLyrics(picked.text).timed);
    } catch {
      return false;
    }
  }, [picked]);
  const busy = project.busy;
  const matched = lyrics.timing === "matched";
  const matchedBlocked = useMemo(() => matchedBlockedReason(project), [project.partGenerators]);
  const [error, setError] = useState("");
  // The run is the hook's: it builds and saves its take when it ends, even
  // with this tab (or the part, or the page) gone. Only Stop ends it. The
  // run shows here only while it's the open song's.
  const alignRun = project.lyricsAlignRun;
  const running = alignRun && !alignRun.settled && alignRun.songId === project.songId ? alignRun : null;
  const reason = running
    ? ""
    : !project.hasMedia
      ? t("Choose a media file first.")
      : busy || (project.lyricsAlignRun && !project.lyricsAlignRun.settled)
        ? t("Wait for the current generation operation to finish.")
        : !picked || !timed
          ? t("Pick lyrics with times, or find them on LRCLIB.")
          : matched && matchedBlocked
            ? matchedBlocked
            : "";
  const countLyrics = () => count("vocals_lyrics", {
    kind: matched ? "matched" : "timed",
    language: languageCode(lyrics.guessedLanguage),
    lyrics: ["pasted", "lookup", "lrc"].includes(picked.origin) ? picked.origin : "pasted",
  });

  const make = () => {
    if (reason) return;
    const lines = matched
      ? timedLyricLines(picked.text, {
          lang: lyrics.guessedLanguage,
          readings: lyrics.japanese ? picked.readings || null : null,
        })
      : null;
    if (matched && !lines) return;
    if (matched) {
      setError("");
      try {
        if (typeof project.startLyricsAlign !== "function") throw new Error(t("Desktop app only"));
        // The hook runs the alignment and saves the take when it ends; this
        // tab only starts it and counts the use.
        project.startLyricsAlign({
          lines: lines.lines,
          lang: lines.lang,
          beatMap: songBeatMap(project, parts),
          lyricsId: picked.id,
          onMade: countLyrics,
        });
      } catch (err) {
        setError(err?.message || t("Timing the words failed. Try again."));
      }
      return;
    }
    const take = timedLyricsTake({
      text: picked.text,
      lang: lyrics.guessedLanguage,
      readings: lyrics.japanese ? picked.readings || null : null,
      beatMap: songBeatMap(project, parts),
      lyricsId: picked.id,
    });
    if (!take) return;
    // The take was made, so its lyrics count (the words themselves never
    // leave the device).
    countLyrics();
    vocals.addTake(take);
  };

  const ctaLabel = running
    ? running.separating || !running.total
      ? t("Finding the voice…")
      : t("Timing words {done}/{total}", { done: Math.min(running.done + 1, running.total), total: running.total })
    : matched
      ? t("Generate lyrics take")
      : t("Make lyrics take");
  const ctaTitle = running
    ? t("Stop")
    : matched
      ? matchedBlocked || reason || t("Make a take with each word timed to the voice")
      : reason || t("Make a take from these lyrics");

  return (
    <aside className="console-rail">
      <WorkTabs project={project} part="vocals" />
      <section className="rail-sec">
        <div className="model-plate">
          <div className="model-plate-top">
            <div className="model-plate-name">{t("Timed lyrics")}</div>
          </div>
        </div>
        <LyricsField lyrics={lyrics} disabled={busy || Boolean(running)} timed />
        <div className="variant-field">
          <div className="field-line">
            <label>{t("Timing")}</label>
          </div>
          <div className="lyric-list lyric-timing" role="radiogroup" aria-label={t("Timing")}>
            <div className={"lyric-row" + (!matched ? " active" : "")}>
              <button
                type="button"
                className="lyric-row-pick"
                role="radio"
                aria-checked={!matched}
                onClick={() => lyrics.setTiming("written")}
                disabled={busy || Boolean(running)}
                title={t("Each line starts at the file's time, its words spread across it")}
              >
                <span className="lyric-dot" aria-hidden="true" />
                <b>{t("Line by line")}</b>
                <small>{t("Instant, from the file's times")}</small>
              </button>
            </div>
            <div className={"lyric-row" + (matched ? " active" : "")}>
              <button
                type="button"
                className="lyric-row-pick"
                role="radio"
                aria-checked={matched}
                onClick={() => lyrics.setTiming("matched")}
                disabled={busy || Boolean(running) || Boolean(matchedBlocked)}
                title={matchedBlocked || t("Listens to the song and starts each word where it's sung")}
              >
                <span className="lyric-dot" aria-hidden="true" />
                <b>{t("Word by word")}</b>
                <small>{t("Times each word to the voice")}</small>
              </button>
            </div>
          </div>
        </div>
        <div className="generation-actions">
          <button
            className={"gen-cta" + (running ? " is-stop" : "")}
            onClick={running ? () => project.cancelLyricsAlign?.() : make}
            disabled={running ? false : Boolean(reason)}
            aria-describedby="lyrics-cta-reason"
            title={ctaTitle}
          >
            {running
              ? <><span className="cta-spinner" aria-hidden="true" /> {ctaLabel}</>
              : <>{matched ? <I.boltFill /> : <I.list />} {ctaLabel}</>}
          </button>
          <span id="lyrics-cta-reason" className="sr-only">{running ? t("Stop") : reason}</span>
          {error && <span className="reused-name is-warn lyric-error" role="alert">{error}</span>}
        </div>
      </section>
    </aside>
  );
}
