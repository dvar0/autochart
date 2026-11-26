import { useMemo } from "react";
import { I } from "../../../icons.jsx";
import { t } from "../../../i18n/index.js";
import { parseLyrics, timedLyricsVocals } from "../../../lib/chart/lyrics.js";
import { parseChart } from "../../../lib/chart/parseChart.js";
import { versionLeadInMs } from "../../../../shared/projectFile.js";
import { FINAL_SLOT_ORDER } from "../../../services/finalChart.js";
import { newVersionId } from "../../../services/songSchema.js";
import WorkTabs from "../WorkTabs.jsx";
import { LyricsField } from "./LyricSets.jsx";

// The name a take made here is saved with (shown translated, see takeNames.js).
export const TIMED_LYRICS_NAME = "Timed lyrics";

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

// The vocals rail's Lyrics tab: a take from lyrics with times (LRCLIB's, or
// an .lrc), with no model. Each line starts at its time and its syllables
// spread out until the next line; the words have no pitch, so the games show
// them as lyrics with nothing to sing. The take lands in the deck like any
// other, and the Edit tab moves its words.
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
  const reason = !project.hasMedia
    ? t("Choose a media file first.")
    : busy
      ? t("Wait for the current generation operation to finish.")
      : !picked || !timed
        ? t("Pick lyrics with times, or find them on LRCLIB.")
        : "";

  const make = () => {
    if (reason) return;
    const made = timedLyricsVocals(picked.text, {
      lang: lyrics.guessedLanguage,
      readings: lyrics.japanese ? picked.readings || null : null,
      ...songBeatMap(project, parts),
    });
    if (!made) return;
    const now = Date.now();
    const noteCount = made.vocals.lines[0].notes.length;
    vocals.addTake({
      id: newVersionId("lyrics"),
      name: TIMED_LYRICS_NAME,
      source: "generated",
      status: "charted",
      part: "vocals",
      createdAt: now,
      updatedAt: now,
      settings: { difficulty: "expert", model: TIMED_LYRICS_NAME },
      meta: { noteCount, durationSec: 0, lyricsId: picked.id },
      vocals: made.vocals,
    });
  };

  return (
    <aside className="console-rail">
      <WorkTabs project={project} part="vocals" />
      <section className="rail-sec">
        <div className="model-plate">
          <div className="model-plate-top">
            <div className="model-plate-name">{t("Timed lyrics")}</div>
          </div>
        </div>
        <LyricsField lyrics={lyrics} disabled={busy} timed />
        <div className="generation-actions">
          <button
            className="gen-cta"
            onClick={make}
            disabled={Boolean(reason)}
            aria-describedby="lyrics-cta-reason"
            title={reason || t("Make a take from these lyrics")}
          >
            <I.list /> {t("Make lyrics take")}
          </button>
          <span id="lyrics-cta-reason" className="sr-only">{reason}</span>
        </div>
      </section>
    </aside>
  );
}
