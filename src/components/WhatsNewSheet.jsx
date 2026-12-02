import { useEffect, useState } from "react";
import { I } from "../icons.jsx";
import { t } from "../i18n/index.js";
import ProgressRing from "./ProgressRing.jsx";
import ReleaseCard, { ReleaseContent, ReleaseNotesLink } from "./ReleaseCard.jsx";
import { packDownloadSizeById } from "../data/generationCatalog.js";
import { downloadableModelById } from "../data/modelFamilies.js";
import { listGenerators } from "../services/generation.js";
import { installAssets, subscribeModelInstallEvents } from "../services/modelSetup.js";

// Outlives the window, keyed by packId so closing and reopening mid-download
// keeps the progress without bleeding into a different release's action.
const modelInstalls = new Map();

function getModelInstall(packId) {
  return modelInstalls.get(packId) || { status: "", percent: 0, error: "" };
}

// Downloads the release's model right here, the way Settings would.
function ModelButton({ action }) {
  const packId = action.packId || "";
  const family = downloadableModelById(action.familyId || packId);
  const [install, setInstall] = useState(() => getModelInstall(packId));
  const update = (next) => {
    const updated = { ...getModelInstall(packId), ...next };
    modelInstalls.set(packId, updated);
    setInstall(updated);
  };

  useEffect(() => {
    const current = getModelInstall(packId);
    setInstall(current);
    if (current.status === "installing" || current.status === "done") return undefined;
    let active = true;
    listGenerators()
      .then((manifest) => {
        const ready = Boolean(manifest?.generators?.find((g) => g.id === family?.generatorId)?.setup?.ready);
        if (active) update({ status: ready ? "done" : "idle" });
      })
      .catch(() => active && update({ status: "idle" }));
    return () => {
      active = false;
    };
  }, [packId, family?.generatorId]);

  useEffect(() => subscribeModelInstallEvents((event) => {
    if (getModelInstall(packId).status !== "installing") return;
    if (Number.isFinite(event?.percent)) update({ percent: Math.round(event.percent) });
  }), [packId]);

  const start = async () => {
    update({ status: "installing", percent: 0, error: "" });
    try {
      await installAssets(action.packId);
      update({ status: "done", percent: 100 });
    } catch (err) {
      update({ status: "failed", error: err?.message || t("The download didn't finish.") });
    }
  };

  if (!family) return null;
  const size = packDownloadSizeById(packId);
  if (install.status === "done") {
    return (
      <button type="button" className="btn-primary release-done" disabled>
        <I.check /> {t("{model} is ready", { model: family.label })}
      </button>
    );
  }
  if (install.status === "installing") {
    return (
      <button type="button" className="btn-primary" disabled>
        <ProgressRing value={install.percent || null} /> {t("Downloading {percent}%", { percent: install.percent || 0 })}
      </button>
    );
  }
  const idleLabel = size
    ? t("Download {model} · {size}", { model: family.label, size })
    : t("Download {model}", { model: family.label });
  return (
    <>
      {install.status === "failed" && <span className="release-error" role="alert">{t("The download didn't finish.")}</span>}
      <button type="button" className="btn-primary" onClick={start} disabled={!install.status}>
        <I.download /> {install.status === "failed" ? t("Try again") : idleLabel}
      </button>
    </>
  );
}

// What changed since the version this computer last ran: the newest release in
// full, anything skipped in between as a short list. Opens once after an
// update, and again from the update window.
export default function WhatsNewSheet({ entries, onClose }) {
  const [latest, ...earlier] = entries;
  // Versions skipped in between join the quiet list.
  const fixes = [
    ...(latest?.fixes || []),
    ...earlier.flatMap((entry) => [
      ...entry.features.map((feature) => t("{title}: {text}", { title: t(feature.title), text: t(feature.text) })),
      ...(entry.fixes || []),
    ]),
  ];

  if (!latest) {
    return (
      <ReleaseCard label={t("What's new")} title={t("Nothing new yet")} sub={t("This version has no notes.")} onClose={onClose} />
    );
  }

  return (
    <ReleaseCard
      label={t("What's new")}
      kicker={t("New in {version}", { version: latest.version })}
      title={t(latest.headline)}
      sub={t(latest.sub)}
      image={latest.image}
      onClose={onClose}
      footer={
        <>
          <div className="release-foot-meta">
            <ReleaseNotesLink url={latest.notesUrl} />
          </div>
          <button type="button" className="settings-secondary" onClick={onClose}>
            {t("Close")}
          </button>
          {latest.action?.kind === "install-model" && <ModelButton action={latest.action} />}
        </>
      }
    >
      <ReleaseContent features={latest.features} fixes={fixes} />
    </ReleaseCard>
  );
}
