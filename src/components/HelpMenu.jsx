import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { I } from "../icons.jsx";
import { t } from "../i18n/index.js";
import { SITE_LINKS } from "../data/siteLinks.js";

// The rail's Help item: a small menu that opens upward from it, with the
// docs, the feedback sheet and the issue tracker.
export default function HelpMenu({ onFeedback }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState(null);
  const buttonRef = useRef(null);
  const menuRef = useRef(null);

  // The rail scrolls and clips, so the menu is placed on the window, just
  // above the button and starting at its left edge.
  useLayoutEffect(() => {
    if (!open || !buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    setPlace({ left: rect.left, bottom: window.innerHeight - rect.top + 6 });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (menuRef.current?.contains(event.target) || buttonRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={"rail-item quiet rail-help-item" + (open ? " open" : "")}
        onClick={() => setOpen((value) => !value)}
        title={t("Help and feedback")}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <I.help />
        <span className="rail-item-label">{t("Help and feedback")}</span>
      </button>
      {open && place && (
        <div ref={menuRef} className="help-menu" role="menu" style={{ left: place.left, bottom: place.bottom }}>
          <a className="help-menu-item" role="menuitem" href={SITE_LINKS.docs} target="_blank" rel="noreferrer" onClick={() => setOpen(false)}>
            <I.book />
            <span>{t("Docs")}</span>
            <I.open className="help-menu-out" />
          </a>
          <button
            type="button"
            className="help-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onFeedback();
            }}
          >
            <I.chat />
            <span>{t("Send feedback")}</span>
          </button>
          <a className="help-menu-item" role="menuitem" href={SITE_LINKS.issues} target="_blank" rel="noreferrer" onClick={() => setOpen(false)}>
            <I.github />
            <span>{t("Issues on GitHub")}</span>
            <I.open className="help-menu-out" />
          </a>
        </div>
      )}
    </>
  );
}
