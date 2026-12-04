import { useEffect, useState } from "react";
import { I } from "../icons.jsx";
import { msg, t } from "../i18n/index.js";
import { electronPlatform, isWebApp } from "../services/runtimeBridge.js";
import { sendFeedback } from "../services/feedback.js";

// Send feedback: an idea, a problem or anything else, straight from the app,
// no account needed. Desktop sends through the main process
// (electron/feedback.cjs); the browser version posts to /api/feedback.
const KINDS = [
  { id: "idea", name: msg("Idea"), placeholder: msg("What would make Autochart better?") },
  { id: "problem", name: msg("Problem"), placeholder: msg("What happened, and what did you expect?") },
  { id: "other", name: msg("Other"), placeholder: msg("Anything else on your mind.") },
];

const PLATFORM_NAMES = { linux: "Linux", win32: "Windows", darwin: "macOS" };

// The browser build's own version when the caller has none (the web app has
// no update state).
const WEB_VERSION = typeof __AUTOCHART_VERSION__ === "string" ? __AUTOCHART_VERSION__ : "";

function systemLine(version) {
  const platform = electronPlatform();
  const os = PLATFORM_NAMES[platform] || t("Browser");
  return [version ? `Autochart ${version}` : "Autochart", os].join(" · ");
}

export default function FeedbackSheet({ version = "", initialText = "", onClose, onSent }) {
  const shownVersion = version || WEB_VERSION;
  const [kind, setKind] = useState("idea");
  const [text, setText] = useState(initialText);
  const [contact, setContact] = useState("");
  const [withSystem, setWithSystem] = useState(true);
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  const current = KINDS.find((item) => item.id === kind);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setError(false);
    const result = await sendFeedback({
      kind,
      text: message,
      contact,
      includeSystem: withSystem,
      version: shownVersion,
    }).catch(() => ({ ok: false }));
    setSending(false);
    if (result?.ok) {
      setSent(true);
      onSent?.();
    } else {
      // The text stays, so it can be sent again.
      setError(true);
    }
  };

  return (
    <>
      <div className="settings-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <section className="settings-sheet feedback-sheet" role="dialog" aria-label={t("Send feedback")}>
        <header className="ms-head">
          <h2>{t("Send feedback")}</h2>
          <button type="button" className="ms-close" onClick={onClose} aria-label={t("Close feedback")} title={t("Close (Esc)")}>
            <I.plus />
          </button>
        </header>
        {sent ? (
          <div className="settings-sheet-body feedback-sent">
            <span className="feedback-sent-mark" aria-hidden="true"><I.check /></span>
            <b>{t("Thanks, it's sent.")}</b>
            <span>{contact.trim() ? t("You may get a reply at {contact}.", { contact: contact.trim() }) : t("Every message gets read.")}</span>
            <div className="feedback-foot">
              <button
                type="button"
                className="settings-secondary"
                onClick={() => {
                  setText("");
                  setSent(false);
                }}
              >
                {t("Send another")}
              </button>
              <button type="button" className="btn-primary" onClick={onClose}>{t("Done")}</button>
            </div>
          </div>
        ) : (
          <form
            className="settings-sheet-body feedback-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="segmented feedback-kinds" role="radiogroup" aria-label={t("Feedback type")}>
              {KINDS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  className={kind === item.id ? "active" : ""}
                  aria-checked={kind === item.id}
                  onClick={() => setKind(item.id)}
                >
                  {t(item.name)}
                </button>
              ))}
            </div>
            <textarea
              className="feedback-text"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t(current.placeholder)}
              rows={8}
              maxLength={4000}
              autoFocus
            />
            <label className="feedback-field">
              <span>{t("Reply to")} <small>{t("optional")}</small></span>
              <input
                type="text"
                value={contact}
                onChange={(event) => setContact(event.target.value)}
                placeholder={t("Email or Discord name")}
                maxLength={200}
                spellCheck={false}
              />
            </label>
            <div className="folder-option feedback-system">
              <span id="feedback-system">
                {t("Include version and system")}
                <small>{systemLine(shownVersion)}</small>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={withSystem}
                aria-labelledby="feedback-system"
                className={"model-switch" + (withSystem ? " on" : "")}
                onClick={() => setWithSystem((value) => !value)}
              >
                <span className="model-switch-knob" aria-hidden="true" />
              </button>
            </div>
            <div className="feedback-foot">
              <span className="feedback-fine">
                {error
                  ? <span className="feedback-error">{t("Couldn't send it — try again.")}</span>
                  : isWebApp() ? t("Songs and charts stay in this browser.") : t("Songs and charts stay on this computer.")}
              </span>
              <button type="submit" className="btn-primary" disabled={!text.trim() || sending}>
                {sending ? t("Sending…") : t("Send")}
              </button>
            </div>
          </form>
        )}
      </section>
    </>
  );
}
