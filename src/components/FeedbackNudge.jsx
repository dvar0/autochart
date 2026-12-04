import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { I } from "../icons.jsx";
import { t } from "../i18n/index.js";
import { sendFeedback } from "../services/feedback.js";

// The rare ask in the corner after someone has exported a good number of
// charts. It never blocks: the app keeps working behind it, closing it means
// "not now". In dev builds it can also be opened by hand through
// window.__feedbackNudge().

export default function FeedbackNudge({ onMore, onLater, onNever, onSent }) {
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  // Sits beside the rail's Help item, where feedback lives after this, and
  // away from the buttons that led here.
  // The rail can be collapsed or widened while it's open, so it follows.
  const [left, setLeft] = useState(null);
  useLayoutEffect(() => {
    const help = document.querySelector(".rail-help-item");
    if (!help) return undefined;
    const place = () => setLeft(help.getBoundingClientRect().right + 16);
    place();
    const observer = new ResizeObserver(place);
    observer.observe(help);
    return () => observer.disconnect();
  }, []);
  const place = left == null ? undefined : { left, right: "auto" };

  const submit = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setError(false);
    const result = await sendFeedback({ kind: "other", text: message, includeSystem: true }).catch(() => ({ ok: false }));
    setSending(false);
    if (result?.ok) {
      setSent(true);
      onSent?.();
    } else {
      // The text stays, so it can be sent again.
      setError(true);
    }
  };

  // The thanks closes by itself after a moment.
  const onLaterRef = useRef(onLater);
  onLaterRef.current = onLater;
  useEffect(() => {
    if (!sent) return undefined;
    const timer = setTimeout(() => onLaterRef.current(), 3000);
    return () => clearTimeout(timer);
  }, [sent]);

  if (sent) {
    return (
      <aside className="nudge nudge-sent" role="status" style={place}>
        <span className="nudge-sent-mark" aria-hidden="true"><I.check /></span>
        <b>{t("Thanks, it's sent.")}</b>
      </aside>
    );
  }

  return (
    <aside className="nudge" role="dialog" aria-label={t("Feedback")} style={place}>
      <button type="button" className="nudge-close" onClick={onLater} aria-label={t("Not now")} title={t("Not now")}>
        <I.plus />
      </button>
      <div className="nudge-head">
        <b>{t("Anything Autochart should do better?")}</b>
      </div>
      <form
        className="nudge-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          type="text"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={t("One idea or problem is plenty")}
          aria-label={t("Anything Autochart should do better?")}
          maxLength={4000}
        />
        <button type="submit" className="btn-primary" disabled={!text.trim() || sending}>
          {sending ? t("Sending…") : t("Send")}
        </button>
      </form>
      {error && <div className="nudge-error">{t("Couldn't send it — try again.")}</div>}
      <div className="nudge-foot">
        <button type="button" className="nudge-link" onClick={() => onMore(text)}>{t("Write more")}</button>
        <button type="button" className="nudge-link quiet" onClick={onNever}>{t("Don't ask again")}</button>
      </div>
    </aside>
  );
}
