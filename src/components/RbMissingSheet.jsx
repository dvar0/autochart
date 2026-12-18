import { useEffect, useState } from "react";
import { I } from "../icons.jsx";
import { t, useLanguage } from "../i18n/index.js";
import { DIFF } from "../data/difficultyMetadata.js";
import { PART_BY_ID } from "../data/modelFamilies.js";
import { PartIcon } from "../pages/generate/parts.jsx";
import { queueMissingDifficulties } from "../services/generationQueue.js";
import { rbMissingRows } from "../../shared/rbMissingQueue.js";

// Rock Band 3 export needs Easy, Medium, Hard and Expert on every charted
// part. This sheet names what is missing and queues generation for exactly
// those parts and difficulties.
export default function RbMissingSheet({ songId = "", missing = {}, onClose }) {
  useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rows = rbMissingRows(missing).map((row) => ({
    ...row,
    label: row.part === "keys" ? t("Keys") : t(PART_BY_ID[row.part]?.label || row.part),
  }));
  const queueable = rows.some((row) => row.generatable);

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
      const result = await queueMissingDifficulties(songId, missing);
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
            {t("Rock Band 3 needs Easy, Medium, Hard, and Expert for each part. Generate the missing difficulties first.")}
          </p>
          <div className="rb-missing-list">
            {rows.map((row) => (
              <div
                key={row.part}
                className={"rb-missing-row" + (row.generatable ? "" : " is-unavailable")}
                data-part={row.part}
                data-generatable={row.generatable ? "true" : "false"}
              >
                <span className="rb-missing-part">
                  <PartIcon part={row.part} />
                  {row.label}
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
                    {t("Keys needs all four difficulties in the chart already.")}
                  </span>
                )}
              </div>
            ))}
          </div>
          {error && <p className="rb-missing-error" role="alert">{error}</p>}
          <footer className="rb-pack-foot">
            <button type="button" className="settings-secondary" onClick={onClose} disabled={busy}>
              {t("Cancel")}
            </button>
            <button type="button" className="btn-primary" onClick={() => void generate()} disabled={busy || !queueable}>
              <I.queue aria-hidden="true" />
              {t("Generate missing difficulties")}
            </button>
          </footer>
        </div>
      </section>
    </>
  );
}
