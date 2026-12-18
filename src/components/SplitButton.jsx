import { useRef, useState } from "react";
import { I } from "../icons.jsx";
import { t, useLanguage } from "../i18n/index.js";
import ExportMenu from "./ExportMenu.jsx";
import useExportFormatDefault from "../hooks/useExportFormatDefault.js";
import { defaultFormatId, formatById, formatTitle, hasFormatChoice } from "../data/exportFormats.js";
import { isWebApp } from "../services/runtimeBridge.js";

// One button shape, two hit areas: the action for the chosen format and a
// narrow chevron segment that opens the format menu.
export default function SplitButton({
  kind = "export",
  className = "",
  stateClass = "",
  icon = null,
  label,
  ariaLabel,
  disabled = false,
  blockedTitle = "",
  placement,
  onAction,
  onPick,
}) {
  useLanguage();
  const platform = isWebApp() ? "web" : "desktop";
  const [open, setOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [defaultId, setDefault] = useExportFormatDefault(kind, platform);
  const wrapperRef = useRef(null);
  const mainRef = useRef(null);
  const toggleRef = useRef(null);
  const format = formatById(defaultId) || formatById(defaultFormatId(kind, platform));
  const formatTtl = formatTitle(format, kind);
  const title = disabled ? blockedTitle || formatTtl : formatTtl;
  const toggleLabel = kind === "library" ? t("Choose save format") : t("Choose export format");
  // With one format there's nothing to choose: a plain button.
  const choice = hasFormatChoice(kind, platform);
  const state = (stateClass ? ` ${stateClass}` : "") + (choice ? "" : " is-single");
  const variantClass = className ? ` ${className}` : "";

  const close = () => {
    setOpen(false);
    setKeyboardOpen(false);
  };

  return (
    <div ref={wrapperRef} className={"split-btn" + state}>
      <button
        ref={mainRef}
        type="button"
        className={`split-main-btn${variantClass}`}
        onClick={(event) => {
          close();
          onAction?.(format.id, event);
        }}
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
      >
        {icon}
        <span>{label}</span>
      </button>
      {choice && <button
        ref={toggleRef}
        type="button"
        className={`split-toggle${variantClass}`}
        onClick={(event) => {
          setKeyboardOpen(event.detail === 0);
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          setKeyboardOpen(true);
          setOpen(true);
        }}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={toggleLabel}
        title={toggleLabel}
      >
        <I.chev aria-hidden="true" />
      </button>}
      {choice && open && (
        <ExportMenu
          kind={kind}
          platform={platform}
          mode="run"
          defaultId={defaultId}
          placement={placement}
          focusFirst={keyboardOpen}
          anchorRef={wrapperRef}
          triggerRef={toggleRef}
          onDefault={setDefault}
          onPick={(formatId) => (onPick || onAction)?.(formatId, { currentTarget: mainRef.current })}
          onClose={close}
        />
      )}
    </div>
  );
}
