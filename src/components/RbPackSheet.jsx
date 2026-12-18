import { useEffect, useMemo, useState } from "react";
import { I } from "../icons.jsx";
import { t, tn } from "../i18n/index.js";
import { PartIcon } from "../pages/generate/parts.jsx";

// A multi-song Rock Band pack: pick which songs to import. Locked (encrypted
// audio) songs are listed, disabled, and never checkable.
export default function RbPackSheet({ packs = [], singleSelect = false, onImport, onClose }) {
  const rows = useMemo(() => packs.flatMap((pack, packIndex) =>
    (pack.songs || []).map((song) => ({
      key: `${packIndex}:${song.index ?? song.rbSource?.songIndex ?? 0}`,
      pack,
      packIndex,
      song,
      title: song.title || song.shortName || song.rbSource?.title || "",
      artist: song.artist || song.rbSource?.artist || "",
      year: song.year ?? song.rbSource?.year ?? "",
      parts: song.parts || song.rbSource?.parts || [],
      locked: song.audioLocked ?? song.rbSource?.audioLocked ?? false,
      unusable: song.audioUnusable ?? song.rbSource?.audioUnusable ?? false,
      source: song.rbSource,
    }))), [packs]);
  const unlocked = useMemo(() => rows.filter((row) => !row.locked && !row.unusable && row.source), [rows]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(() => new Set(singleSelect ? [] : unlocked.map((row) => row.key)));

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((row) =>
      [row.title, row.artist, row.song.shortName, row.pack.title].some((value) => String(value || "").toLowerCase().includes(needle))
    );
  }, [rows, query]);

  const toggle = (row) => {
    if (row.locked || row.unusable || !row.source) return;
    setSelected((current) => {
      if (singleSelect) return new Set([row.key]);
      const next = new Set(current);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      return next;
    });
  };

  const chosen = rows.filter((row) => selected.has(row.key) && !row.locked && !row.unusable && row.source);
  const allBlocked = rows.length > 0 && unlocked.length === 0;
  const allLocked = allBlocked && rows.every((row) => row.locked);
  const blockedReason = (row) => row.locked
    ? t("This song's audio is locked, so it can't be imported.")
    : t("This song's audio file is damaged, so it can't be imported.");
  const blockedBadge = (row) => row.locked
    ? t("Audio locked — can't be imported")
    : t("Audio damaged — can't be imported");
  const packName = packs.length === 1 ? (packs[0].title || packs[0].file?.name || "") : "";

  return (
    <>
      <div className="settings-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <section
        className="settings-sheet rb-pack-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={singleSelect ? t("Choose a song to open") : t("Choose songs to import")}
      >
        <header className="ms-head">
          <div>
            <h2>{singleSelect ? t("Choose a song to open") : t("Choose songs to import")}</h2>
            {packName && <small className="rb-pack-sub">{packName}</small>}
          </div>
          <button
            type="button"
            className="ms-close"
            onClick={onClose}
            aria-label={t("Close song picker")}
            title={t("Close (Esc)")}
          >
            <I.close />
          </button>
        </header>
        <div className="settings-sheet-body rb-pack-body">
          <div className="search rb-pack-search">
            <I.search aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("Filter songs")}
              aria-label={t("Filter songs")}
            />
          </div>
          {!singleSelect && (
            <div className="rb-pack-actions">
              <button
                type="button"
                className="btn-quiet"
                onClick={() => setSelected(new Set(filtered.filter((row) => !row.locked && !row.unusable && row.source).map((row) => row.key)))}
                disabled={!filtered.some((row) => !row.locked && !row.unusable && row.source)}
              >
                {t("Select all")}
              </button>
              <button type="button" className="btn-quiet" onClick={() => setSelected(new Set())} disabled={!selected.size}>
                {t("Select none")}
              </button>
            </div>
          )}
          {allBlocked && (
            <p className="rb-pack-note" role="status">
              {allLocked
                ? t("All songs in this file have locked audio and can't be imported.")
                : t("All songs in this file can't be imported.")}
            </p>
          )}
          <div className="rb-pack-list" role={singleSelect ? "radiogroup" : "group"}>
            {filtered.length === 0 ? (
              <p className="rb-pack-empty">{t("No songs found in {name}.", { name: packName || (packs.length === 1 ? packs[0]?.file?.name || "" : t("this file")) })}</p>
            ) : filtered.map((row) => {
              const blocked = row.locked || row.unusable;
              const active = selected.has(row.key) && !blocked;
              return (
                <button
                  key={row.key}
                  type="button"
                  role={singleSelect ? "radio" : "checkbox"}
                  aria-checked={active}
                  aria-disabled={blocked || undefined}
                  disabled={blocked || !row.source}
                  className={"rb-pack-row" + (blocked ? " is-locked" : "") + (active ? " is-selected" : "")}
                  onClick={() => toggle(row)}
                  title={blocked ? blockedReason(row) : undefined}
                >
                  <span className="rb-pack-check" aria-hidden="true">{active ? <I.check /> : null}</span>
                  <span className="rb-pack-main">
                    <span className="rb-pack-title">{row.title}</span>
                    <span className="rb-pack-meta">
                      {[row.artist, row.year].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="rb-pack-parts" aria-hidden="true">
                    {row.parts.map((part) => <PartIcon key={part} part={part} />)}
                  </span>
                  {blocked && <span className="rb-pack-badge">{blockedBadge(row)}</span>}
                </button>
              );
            })}
          </div>
          <footer className="rb-pack-foot">
            <button type="button" className="settings-secondary" onClick={onClose}>{t("Cancel")}</button>
            <button
              type="button"
              className="btn-primary"
              disabled={!chosen.length}
              onClick={() => onImport?.(chosen.slice(0, singleSelect ? 1 : chosen.length).map((row) => row.source))}
            >
              {singleSelect
                ? t("Open song")
                : tn(chosen.length, "Import {count} song", "Import {count} songs")}
            </button>
          </footer>
        </div>
      </section>
    </>
  );
}
