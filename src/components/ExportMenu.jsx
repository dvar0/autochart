import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { I } from "../icons.jsx";
import { t, useLanguage } from "../i18n/index.js";
import { loadVideoExportSheet } from "./videoExportSheetLoader.js";
import { EXPORT_GROUPS, defaultFormatId, formatsFor, hasFormatChoice } from "../data/exportFormats.js";

// The export format picker: fixed popover under its button (flipped above
// when there's no room), grouped rows, and a star per row that marks the
// default. Rows run the format once; in Settings a row sets the default.
export default function ExportMenu({
  kind = "export",
  platform = "desktop",
  mode = "run",
  defaultId,
  includeVideo = kind === "export",
  placement = "auto",
  focusFirst = false,
  anchorRef,
  triggerRef,
  onDefault,
  onPick,
  onClose,
}) {
  useLanguage();
  const menuRef = useRef(null);
  const pickRefs = useRef([]);
  const [place, setPlace] = useState(null);
  const [active, setActive] = useState(focusFirst ? 0 : -1);

  const currentDefault = defaultId || defaultFormatId(kind, platform);
  const all = formatsFor(kind, platform);
  // A star to pick the default only when there's more than one to pick from.
  const canDefault = kind !== "batch" && hasFormatChoice(kind, platform, { defaults: true });
  // Grouped by game; a menu with a single game (Save in the browser) needs no headings.
  const byGame = EXPORT_GROUPS.map((group) => ({ ...group, formats: all.filter((format) => format.group === group.id) }))
    .filter((group) => group.formats.length);
  const groups = kind === "library" && byGame.length < 2
    ? [{ id: "library", label: "", formats: all }]
    : byGame;
  const video = includeVideo && kind === "export" ? all.find((format) => format.group === "video") : null;
  const rows = [...groups.flatMap((group) => group.formats), ...(video ? [video] : [])];

  // Fetched while the menu is open, so picking Video opens its sheet at once.
  const offersVideo = Boolean(video) && mode === "run";
  useEffect(() => {
    if (offersVideo) loadVideoExportSheet().catch(() => {});
  }, [offersVideo]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = anchorRef?.current;
    if (!menu || !anchor) return undefined;
    const placeMenu = () => {
      const rect = anchor.getBoundingClientRect();
      // offset sizes ignore the reveal animation's scale.
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      const gap = 6;
      const margin = 8;
      const below = window.innerHeight - rect.bottom - gap;
      const above = rect.top - gap;
      const flip = placement === "up" || (below < height && above > below);
      const top = flip
        ? Math.max(margin, rect.top - gap - height)
        : Math.min(window.innerHeight - height - margin, rect.bottom + gap);
      const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
      setPlace({ top, left, flip });
    };
    placeMenu();
    window.addEventListener("resize", placeMenu);
    window.addEventListener("scroll", placeMenu, true);
    return () => {
      window.removeEventListener("resize", placeMenu);
      window.removeEventListener("scroll", placeMenu, true);
    };
  }, [anchorRef, placement]);

  const placed = Boolean(place);
  useEffect(() => {
    if (!placed) return;
    if (focusFirst) pickRefs.current[0]?.focus({ preventScroll: true });
    else menuRef.current?.focus({ preventScroll: true });
  }, [placed, focusFirst]);

  useEffect(() => {
    const onDown = (event) => {
      if (menuRef.current?.contains(event.target)) return;
      if (triggerRef?.current?.contains(event.target)) return;
      onClose();
    };
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      triggerRef?.current?.focus();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose, triggerRef]);

  const moveActive = (next) => {
    if (!rows.length) return;
    const wrapped = (next + rows.length) % rows.length;
    setActive(wrapped);
    pickRefs.current[wrapped]?.focus({ preventScroll: true });
  };

  const onKeyDown = (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(active < 0 ? 0 : active + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(active < 0 ? rows.length - 1 : active - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveActive(rows.length - 1);
    }
  };

  const choose = (format, event) => {
    if (mode === "default") {
      onDefault?.(format.id);
      onClose();
    } else {
      onPick?.(format.id, event);
      onClose();
    }
    triggerRef?.current?.focus({ preventScroll: true });
  };

  const renderRow = (format) => {
    const index = rows.indexOf(format);
    const isDefault = currentDefault === format.id;
    return (
      <div
        key={format.id}
        className="export-menu-row"
        role="none"
        onMouseEnter={() => setActive(index)}
      >
        <button
          type="button"
          ref={(node) => {
            pickRefs.current[index] = node;
          }}
          className="export-menu-pick"
          role="menuitem"
          onFocus={() => setActive(index)}
          onClick={(event) => choose(format, event)}
        >
          <span className="export-menu-copy">
            <span className="export-menu-head">
              <span className="export-menu-label">
                {t(format.label)}
                {format.ellipsis ? "…" : ""}
              </span>
              {format.experimental && <span className="model-tag beta">{t("Experimental")}</span>}
            </span>
            {format.note && <span className="export-menu-note">{t(format.note)}</span>}
          </span>
          <span className={"export-menu-ext" + (format.film ? " export-menu-film" : "")} aria-hidden="true">
            {format.film ? <I.film /> : format.ext}
          </span>
        </button>
        {format.defaultable && canDefault ? (
          <button
            type="button"
            className={"export-menu-star" + (isDefault ? " is-default" : "")}
            aria-label={isDefault ? t("Default") : t("Make default")}
            aria-pressed={isDefault}
            title={isDefault ? t("Default") : t("Make default")}
            onFocus={() => setActive(index)}
            onClick={(event) => {
              event.stopPropagation();
              onDefault?.(format.id);
            }}
          >
            {isDefault ? <I.star aria-hidden="true" /> : <I.starOutline aria-hidden="true" />}
          </button>
        ) : (
          <span className="export-menu-star-slot" aria-hidden="true" />
        )}
      </div>
    );
  };

  return (
    <div
      ref={menuRef}
      className={"export-menu" + (place?.flip ? " is-above" : "")}
      role="menu"
      tabIndex={-1}
      aria-label={kind === "library" ? t("Save formats") : t("Export formats")}
      style={{ left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? "visible" : "hidden" }}
      onKeyDown={onKeyDown}
    >
      {groups.map((group) => (
        <div
          key={group.id}
          className="export-menu-group"
          role="group"
          aria-label={group.label ? t(group.label) : undefined}
        >
          {group.label && (
            <div className="export-menu-eyebrow" aria-hidden="true">
              {t(group.label)}
            </div>
          )}
          {group.formats.map(renderRow)}
        </div>
      ))}
      {video && <div className="export-menu-group export-menu-video" role="group">{renderRow(video)}</div>}
    </div>
  );
}
