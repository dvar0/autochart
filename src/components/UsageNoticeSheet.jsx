import { t } from "../i18n/index.js";
import ReleaseCard from "./ReleaseCard.jsx";

// The one-time ask before the desktop app sends usage counts. The copy is
// owner-approved; answered once, whichever way, it never opens again
// (App.jsx), and no count is ever sent about the choice itself.
const WHATS_SHARED_URL = "https://github.com/dvar0/autochart/blob/main/docs/privacy.md#usage-counts";

export default function UsageNoticeSheet({ onAnswer }) {
  return (
    <ReleaseCard
      label={t("Usage counts")}
      title={t("Help improve Autochart")}
      onClose={() => onAnswer(null)}
      footer={
        <>
          <div className="release-foot-meta">
            {/* Opens in the system browser, like every outside link. */}
            <a className="release-link" href={WHATS_SHARED_URL} target="_blank" rel="noreferrer">{t("What's shared")}</a>
          </div>
          <button type="button" className="settings-secondary" onClick={() => onAnswer(false)}>
            {t("No thanks")}
          </button>
          <button type="button" className="btn-primary" onClick={() => onAnswer(true)}>
            {t("Share stats")}
          </button>
        </>
      }
    >
      <p className="release-fine">
        {t("Anonymous usage stats show which features get used and where things go wrong, which helps decide what to fix and which models to train next. Songs and charts never leave this computer.")}
      </p>
    </ReleaseCard>
  );
}
