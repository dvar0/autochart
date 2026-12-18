import { useEffect, useState } from "react";
import { I } from "../icons.jsx";
import { currentLanguage, t, useLanguage } from "../i18n/index.js";
import { DIFF } from "../data/difficultyMetadata.js";
import { PART_BY_ID } from "../data/modelFamilies.js";
import { PartIcon } from "../pages/generate/parts.jsx";
import { exportChart } from "../services/generation.js";
import { exportQueue, queueMissingDifficulties, queueMissingDifficultiesBatch } from "../services/generationQueue.js";
import { rbFillPlan, rbMissingRows, rbMissingSongGroups } from "../../shared/rbMissingQueue.js";

const DIFF_ORDER = ["easy", "medium", "hard", "expert"];

function difficultyList(difficulties) {
  const names = DIFF_ORDER.filter((difficulty) => difficulties.includes(difficulty)).map((difficulty) => DIFF[difficulty].name);
  try {
    return new Intl.ListFormat(currentLanguage(), { style: "long", type: "conjunction" }).format(names);
  } catch {
    return names.join(", ");
  }
}

function copyLine(group) {
  const targets = difficultyList(group.targets);
  const source = DIFF[group.source].name;
  if (group.targets.length === 1) {
    return group.comparison === "harder"
      ? t("{difficulty} will be a copy of {source}, so it'll play just as hard.", { difficulty: targets, source })
      : t("{difficulty} will be a copy of {source}, so it'll play easier.", { difficulty: targets, source });
  }
  return group.comparison === "harder"
    ? t("{difficulties} will be copies of {source}, so they'll play just as hard.", { difficulties: targets, source })
    : t("{difficulties} will be copies of {source}, so they'll play easier.", { difficulties: targets, source });
}

// Rock Band 3 export needs Easy, Medium, Hard and Expert on every charted
// part. This sheet names what is missing, queues generation for exactly those
// parts and difficulties, or exports now by filling missing difficulties with
// copies of the nearest difficulty the song has (in the exported file only).
export default function RbMissingSheet({
  songId = "",
  versionId = null,
  missing = {},
  parts = null,
  format = "rb3-xbox360",
  entries = null,
  formatId = null,
  onClose,
  onExported,
}) {
  useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isBatch = Array.isArray(entries) && entries.length > 0;
  const grouped = isBatch ? rbMissingSongGroups(entries) : null;
  const groups = isBatch
    ? grouped.groups
    : [{
        songId,
        title: "",
        artist: "",
        rows: rbMissingRows(missing),
        parts,
        queueable: rbMissingRows(missing).some((row) => row.generatable),
      }];
  const labelFor = (part) => (part === "keys" ? t("Keys") : t(PART_BY_ID[part]?.label || part));
  const anyQueueable = groups.some((group) => group.rows.some((row) => row.generatable));
  const totalRows = groups.reduce((count, group) => count + group.rows.length, 0);
  const copyPlans = isBatch
    ? entries.flatMap((entry) => rbFillPlan(entry.missing, entry.parts))
    : rbFillPlan(missing, parts);
  const copyLines = [...new Set(copyPlans.map(copyLine))];
  const showGroupHeadings = groups.length > 1;

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape" && !busy) onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const generate = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = isBatch
        ? await queueMissingDifficultiesBatch(entries.map((entry) => ({ songId: entry.songId, missing: entry.missing })))
        : await queueMissingDifficulties(songId, missing);
      if (!result?.queued) {
        setError(t("Nothing could be queued."));
        setBusy(false);
        return;
      }
      onClose?.();
    } catch (err) {
      setError(err?.message || t("Could not start generation."));
      setBusy(false);
    }
  };

  const exportCopies = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = isBatch
        ? await exportQueue(formatId || "rb3-pack", { fillMissing: true })
        : await exportChart(songId, versionId, format || "rb3-xbox360", { fillMissing: true });
      if (result?.canceled) {
        setBusy(false);
        return;
      }
      await onExported?.(result);
      onClose?.();
    } catch (err) {
      setError(err?.message || t("The export didn't finish."));
      setBusy(false);
    }
  };

  const renderRow = (row) => (
    <div
      key={row.part}
      className={"rb-missing-row" + (row.generatable ? "" : " is-unavailable")}
      data-part={row.part}
      data-generatable={row.generatable ? "true" : "false"}
    >
      <span className="rb-missing-part">
        <PartIcon part={row.part} />
        {labelFor(row.part)}
      </span>
      <span className="rb-missing-diffs">
        {row.difficulties.map((difficulty) => (
          <span key={difficulty} className="rb-missing-diff" data-difficulty={difficulty}>
            {DIFF[difficulty]?.name || difficulty}
          </span>
        ))}
      </span>
      {!row.generatable && (
        <span className="rb-missing-note">
          {t("Keys can't be generated; Export with copies fills them.")}
        </span>
      )}
    </div>
  );

  return (
    <>
      <div className="settings-sheet-scrim" onClick={() => { if (!busy) onClose?.(); }} aria-hidden="true" />
      <section
        className="settings-sheet rb-missing-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("Missing difficulties")}
      >
        <header className="ms-head">
          <h2>{t("Missing difficulties")}</h2>
          <button
            type="button"
            className="ms-close"
            onClick={onClose}
            disabled={busy}
            aria-label={t("Close")}
            title={t("Close (Esc)")}
          >
            <I.plus />
          </button>
        </header>
        <div className="settings-sheet-body rb-missing-body">
          <p className="rb-missing-intro">
            {t("Rock Band 3 needs Easy, Medium, Hard, and Expert for each part.")}
          </p>
          <div className="rb-missing-list">
            {groups.map((group) => (
              showGroupHeadings ? (
                <div className="rb-missing-group" key={group.songId}>
                  <div className="rb-missing-song">
                    <b>{group.title || t("Untitled song")}</b>
                    {group.artist && <span> · {group.artist}</span>}
                  </div>
                  {group.rows.map(renderRow)}
                </div>
              ) : group.rows.map(renderRow)
            ))}
          </div>
          {error && <p className="rb-missing-error" role="alert">{error}</p>}
          <footer className="rb-pack-foot rb-missing-foot">
            <button type="button" className="settings-secondary" onClick={onClose} disabled={busy}>
              {t("Cancel")}
            </button>
            <div className="rb-missing-copy">
              <button
                type="button"
                className="settings-secondary rb-missing-copy-btn"
                onClick={() => void exportCopies()}
                disabled={busy || !totalRows}
              >
                {t("Export with copies")}
              </button>
              {copyLines.length > 0 && (
                <span className="rb-missing-copy-note">{copyLines.join(" ")}</span>
              )}
            </div>
            <button type="button" className="btn-primary" onClick={() => void generate()} disabled={busy || !anyQueueable}>
              <I.queue aria-hidden="true" />
              {t("Generate missing difficulties")}
            </button>
          </footer>
        </div>
      </section>
    </>
  );
}
