import { useEffect, useState } from "react";
import { I } from "../icons.jsx";
import { t, useLanguage } from "../i18n/index.js";
import { DIFF } from "../data/difficultyMetadata.js";
import { PART_BY_ID } from "../data/modelFamilies.js";
import { PartIcon } from "../pages/generate/parts.jsx";
import { queueMissingDifficulties } from "../services/generationQueue.js";

const PART_ORDER = ["guitar", "bass", "drums", "keys"];
const DIFF_ORDER = ["easy", "medium", "hard", "expert"];

// Rock Band 3 export needs Easy, Medium, Hard and Expert on every charted
// part. This sheet names what is missing and queues generation for exactly
// those parts and difficulties.
export default function RbMissingSheet({ songId = "", missing = {}, onClose }) {
  useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rows = PART_ORDER
    .map((part) => ({
      part,
      label: t(PART_BY_ID[part]?.label || part),
      difficulties: DIFF_ORDER.filter((difficulty) => Array.isArray(missing[part]) && missing[part].includes(difficulty)),
    }))
    .filter((row) => row.difficulties.length);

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
      await queueMissingDifficulties(songId, missing);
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
          <div>
            <h2>{t("Missing difficulties")}</h2>
          </div>
          <button
            type="button"
            className="ms-close"
            onClick={onClose}
            disabled={busy}
            aria-label={t("Close")}
            title={t("Close (Esc)")}
          >
            <I.close />
          </button>
        </header>
        <div className="settings-sheet-body rb-missing-body">
          <p className="rb-missing-intro">
            {t("Rock Band 3 needs Easy, Medium, Hard, and Expert for each part. Generate the missing difficulties first.")}
          </p>
          <div className="rb-missing-list">
            {rows.map((row) => (
              <div key={row.part} className="rb-missing-row" data-part={row.part}>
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
              </div>
            ))}
          </div>
          {error && <p className="rb-missing-error" role="alert">{error}</p>}
          <footer className="rb-pack-foot">
            <button type="button" className="settings-secondary" onClick={onClose} disabled={busy}>
              {t("Cancel")}
            </button>
            <button type="button" className="btn-primary" onClick={() => void generate()} disabled={busy || !rows.length}>
              <I.queue aria-hidden="true" />
              {t("Generate missing difficulties")}
            </button>
          </footer>
        </div>
      </section>
    </>
  );
}
