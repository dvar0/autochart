import { SITE_LINKS } from "../data/siteLinks.js";
import { I } from "../icons.jsx";
import { t } from "../i18n/index.js";

// The one-time tip card, shown once after a good number of exports (the rules
// live in shared/feedbackAsk.js). Like the feedback card it never blocks; any
// outcome — the button, ✕, a page change — ends it for good. The button opens
// the tip jar the way the rail's row does. In dev builds it can also be opened
// by hand through window.__tipNudge().

export default function TipNudge({ onClose }) {
  return (
    <aside className="nudge tip-nudge" role="dialog" aria-label={t("Thanks for using Autochart")}>
      <button type="button" className="nudge-close" onClick={onClose} aria-label={t("Close")} title={t("Close")}>
        <I.plus />
      </button>
      <div className="nudge-head">
        <b>{t("Thanks for using Autochart")}</b>
      </div>
      <p className="tip-nudge-line">{t("It's free and always will be. If you ever feel like it, you can buy me a coffee.")}</p>
      <a
        className="btn-primary tip-nudge-cta"
        href={SITE_LINKS.tips}
        target="_blank"
        rel="noreferrer"
        onClick={onClose}
      >
        {t("Buy me a coffee")}
      </a>
    </aside>
  );
}
