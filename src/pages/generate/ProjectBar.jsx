import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MEDIA_ACCEPT } from "../../services/mediaMetadata.js";
import { I } from "../../icons.jsx";
import ProgressRing from "../../components/ProgressRing.jsx";
import RichText from "../../components/RichText.jsx";
import useCoverArt from "../../hooks/useCoverArt.js";
import { coverArtSeed } from "../../lib/coverArt/render.js";
import { runProgressPercent } from "./GenerationProgress.jsx";
import { PartIcon, PartSlotDots, partSlotTitle } from "./parts.jsx";
import { PARTS } from "../../data/modelFamilies.js";
import { t } from "../../i18n/index.js";

// The generated cover a song without album art gets in the Library and its
// exports, for the title and artist as typed. A song opening shows its cover
// at once (the Library has usually drawn it already); while the title or
// artist is being typed it follows once typing pauses, so each keystroke
// doesn't draw (and keep) a cover.
// The seed once typing pauses (400 ms); with `typing` off it follows at once.
export function useSettledSeed(seed, typing) {
  const [settled, setSettled] = useState(seed);
  useEffect(() => {
    if (seed === settled) return undefined;
    if (!typing) {
      setSettled(seed);
      return undefined;
    }
    const timer = setTimeout(() => setSettled(seed), 400);
    return () => clearTimeout(timer);
  }, [seed, settled, typing]);
  return settled;
}

function useGeneratedCover(details, enabled, typing) {
  const seed = enabled && (details.title || details.artist) ? coverArtSeed(details.title, details.artist) : null;
  const settled = useSettledSeed(seed, typing);
  return useCoverArt(typing ? settled : seed);
}

// Open state for an anchored popover, closed by an outside click or Escape.
function usePopover() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e) => {
      if (!wrapRef.current?.contains(e.target)) setOpen(false);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);
  return { open, setOpen, wrapRef };
}

// Anchored popover. True overlay, so it carries --shadow-pop per the design
// system.
function BarPopover({ icon, label, isSet, className = "", children }) {
  const { open, setOpen, wrapRef } = usePopover();
  return (
    <div className="bar-pop-wrap" ref={wrapRef}>
      <button
        className={"bar-btn" + (open ? " open" : "") + (isSet ? " is-set" : "")}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {icon}
        <span>{label}</span>
        <I.chev className="chev" />
      </button>
      {open && <div className={"bar-pop " + className}>{children}</div>}
    </div>
  );
}

// Change the cover, or go back to the generated one. The cover's own menu
// stacks them with full labels; the Song menu sets them side by side.
function CoverButtons({ hasOwnCover, busy, onPick, onClear, compact = false }) {
  return (
    <div className={compact ? "song-pop-buttons" : "bar-pop-pair"}>
      <label className={"bar-pop-btn" + (busy ? " disabled" : "")} aria-disabled={busy} title={t("Change cover")}>
        <I.image />
        <span>{compact ? t("Change") : t("Change cover")}</span>
        <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={onPick} disabled={busy} />
      </label>
      <button className="bar-pop-btn" onClick={onClear} disabled={busy || !hasOwnCover} title={t("Use a cover made from the title and artist")}>
        <I.spark />
        <span>{compact ? t("Generated") : t("Generated cover")}</span>
      </button>
    </div>
  );
}

// The cover at the start of the bar opens its own small menu.
function CoverMenu({ artUrl, children }) {
  const { open, setOpen, wrapRef } = usePopover();
  return (
    <div className="bar-pop-wrap" ref={wrapRef}>
      <button
        className={"project-bar-art" + (open ? " open" : "")}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={t("Cover")}
        title={t("Cover")}
      >
        {artUrl ? <img src={artUrl} alt="" /> : <I.music />}
      </button>
      {open && (
        <div className="bar-pop bar-pop-cover">
          <div className="bar-pop-cover-preview">{artUrl ? <img src={artUrl} alt="" /> : <I.music />}</div>
          {children}
        </div>
      )}
    </div>
  );
}

// The song's parts. Each pill carries its final slots as four dots, so what
// the song still needs reads at a glance, plus its queue state: while its run
// charts, a ring around its icon fills with the run; while it waits, a badge
// on the icon's corner says its place in the queue. Both stay on the icon, so
// the pill keeps its size. When the title would
// get less than TITLE_ROOM, the pills drop their names (still in the tooltip).
const TITLE_ROOM = 260;

function PartSwitch({ parts, project, disabled, compact }) {
  // A waiting pill's place in the queue.
  const placeLabels = { 1: t("1st"), 2: t("2nd"), 3: t("3rd"), 4: t("4th") };
  // Until the run's first stage reports, the ring turns with no number.
  const runPercent = project?.runningPart ? runProgressPercent(project.genRun) : 0;
  const runValue = runPercent > 1 ? runPercent : null;
  return (
    <div className={"part-switch" + (compact ? " compact" : "")} role="tablist" aria-label={t("Part")}>
      {PARTS.map((item) => {
        const slots = parts.slotsByPart[item.id] || {};
        const running = project?.runningPart === item.id;
        const place = project ? project.partQueuePlace?.(item.id) || 0 : 0;
        const placeLabel = placeLabels[place] || String(place);
        const queueNote = running
          ? t("Generating now")
          : place
            ? t("Waiting to generate ({place})", { place: placeLabel })
            : "";
        return (
          <button
            key={item.id}
            role="tab"
            aria-selected={parts.part === item.id}
            aria-label={t(item.label)}
            className={"part-pill" + (parts.part === item.id ? " active" : "")}
            onClick={() => parts.setPart(item.id)}
            disabled={disabled}
            title={[partSlotTitle(t(item.label), slots), queueNote].filter(Boolean).join(" · ")}
          >
            <span className={"part-glyph" + (running ? " is-run" : "")}>
              {running && <ProgressRing value={runValue} className="part-ring" />}
              <PartIcon part={item.id} />
              {!running && place > 0 && <span className="part-mark is-wait" aria-hidden="true">{place}</span>}
            </span>
            <span className="part-name">{t(item.label)}</span>
            <PartSlotDots filled={slots} />
          </button>
        );
      })}
    </div>
  );
}

// Whether the part pills should drop their names: measured against the bar,
// with the full pills' width remembered from when they last showed names.
let measureCanvas = null;
function textWidth(input) {
  if (!input) return 0;
  measureCanvas ||= document.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  ctx.font = getComputedStyle(input).font;
  return ctx.measureText(input.value || input.placeholder || "").width + 20;
}

function useCompactParts(barRef, title, artist) {
  const [compact, setCompact] = useState(false);
  const fullWidth = useRef(0);
  const measureRef = useRef(() => {});
  // A short title fits beside named pills on a narrower bar.
  useLayoutEffect(() => measureRef.current(), [title, artist]);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return undefined;
    const measure = () => {
      const pills = bar.querySelector(".part-switch");
      if (!pills) return;
      if (!pills.classList.contains("compact")) fullWidth.current = pills.offsetWidth;
      // The title and the actions split the space the pills leave (both
      // grow from zero); the actions never get less than their buttons.
      const style = getComputedStyle(bar);
      const gap = parseFloat(style.columnGap || 0) || 0;
      const art = bar.querySelector(".bar-pop-wrap")?.offsetWidth || 0;
      const actions = bar.querySelector(".project-bar-actions");
      const actionButtons = actions ? [...actions.children] : [];
      const actionsWidth = actionButtons.reduce((sum, child) => sum + child.offsetWidth, 0)
        + Math.max(0, actionButtons.length - 1) * (parseFloat(actions ? getComputedStyle(actions).columnGap : 0) || 0);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const free = bar.clientWidth - padding - gap * (bar.children.length - 1) - art - fullWidth.current;
      const room = free - Math.max(actionsWidth, free / 2);
      const need = Math.min(TITLE_ROOM, Math.max(
        textWidth(bar.querySelector(".project-title-input")),
        textWidth(bar.querySelector(".project-artist-input"))
      ));
      setCompact(room < need);
    };
    measureRef.current = measure;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [barRef]);
  return compact;
}

export default function ProjectBar({ project, parts }) {
  const {
    songId,
    details,
    setField,
    albumUrl,
    background,
    sourceAudioFile,
    sourceAudioName,
    sourceAudioMeta,
    pickAudio,
    pickBackground,
    clearBackground,
    pickAlbumArt,
    clearAlbumArt,
    handleSave,
    busy,
    busyAction,
  } = project;
  const [typing, setTyping] = useState(false);
  const generatedCover = useGeneratedCover(details, !albumUrl && Boolean(songId || sourceAudioFile), typing);
  const artUrl = albumUrl || generatedCover?.url;
  const coverProps = { hasOwnCover: Boolean(albumUrl), busy, onPick: pickAlbumArt, onClear: clearAlbumArt };
  const barRef = useRef(null);
  const compactParts = useCompactParts(barRef, details.title, details.artist);
  // The song's media can't change while a run is on, or while runs are still
  // queued for it: everything after the swap would chart the wrong audio.
  const mediaLocked = busy || Boolean(project.partsQueued);

  return (
    <header className="project-bar" ref={barRef}>
      <CoverMenu artUrl={artUrl}><CoverButtons {...coverProps} /></CoverMenu>

      <div className="project-id" onFocus={() => setTyping(true)} onBlur={() => setTyping(false)}>
        {/* Transparent inputs are a noted exception to the input-border rule:
            the global focus ring + focus border compensate. */}
        <input
          className="project-title-input"
          value={details.title}
          placeholder={t("Untitled song")}
          onChange={setField("title")}
          aria-label={t("Song title")}
        />
        <input
          className="project-artist-input"
          value={details.artist}
          placeholder={t("Unknown artist")}
          onChange={setField("artist")}
          aria-label={t("Artist")}
        />
      </div>

      {parts && <PartSwitch parts={parts} project={project} compact={compactParts} disabled={!project.hasMedia} />}

      <div className="project-bar-actions">
        <BarPopover icon={<I.music />} label={t("Song")} isSet={Boolean(sourceAudioFile)} className="song-pop">
          <div className="bar-pop-current">
            {sourceAudioName ? (
              <>
                <b>{sourceAudioName}</b>
                {sourceAudioMeta && <small>{sourceAudioMeta}</small>}
              </>
            ) : (
              <b>{t("No media yet")}</b>
            )}
          </div>
          <label
            className={"bar-pop-btn" + (sourceAudioFile ? " is-set" : "") + (mediaLocked ? " disabled" : "")}
            aria-disabled={mediaLocked}
          >
            <I.upload />
            <span>{sourceAudioFile ? t("Start new project with this media") : t("Add media")}</span>
            <input type="file" accept={MEDIA_ACCEPT} onChange={pickAudio} disabled={mediaLocked} />
          </label>

          <section className="song-pop-section">
              <span className="song-pop-label">{t("Cover")}</span>
              <div className="song-pop-cover">
                <div className="song-pop-thumb">{artUrl ? <img src={artUrl} alt="" /> : <I.music />}</div>
                <CoverButtons {...coverProps} compact />
              </div>
            </section>
            <section className="song-pop-section">
              <span className="song-pop-label">{t("Background")}</span>
              <div className="song-pop-buttons">
                <label
                  className={"bar-pop-btn" + (background?.type === "image" ? " is-set" : "") + (busy ? " disabled" : "")}
                  aria-disabled={busy}
                  title={t("Image background")}
                >
                  <I.image />
                  <span>{t("Image")}</span>
                  <input type="file" accept="image/*" onChange={pickBackground("image")} disabled={busy} />
                </label>
                <label
                  className={"bar-pop-btn" + (background?.type === "video" ? " is-set" : "") + (busy ? " disabled" : "")}
                  aria-disabled={busy}
                  title={t("Video background")}
                >
                  <I.play />
                  <span>{t("Video")}</span>
                  <input type="file" accept="video/*" onChange={pickBackground("video")} disabled={busy} />
                </label>
                <button className="bar-pop-btn" onClick={clearBackground} disabled={busy || !background} title={t("Remove background")}>
                  <I.trash />
                  <span>{t("Remove")}</span>
                </button>
              </div>
            </section>

          <section className="song-pop-section">
            <span className="song-pop-label">{t("Details")}</span>
            <div className="bar-pop-fields">
              <div className="field">
                <label>{t("Title")}</label>
                <input placeholder={t("Title")} value={details.title} onChange={setField("title")} />
              </div>
              <div className="field">
                <label>{t("Artist")}</label>
                <input placeholder={t("Artist")} value={details.artist} onChange={setField("artist")} />
              </div>
              <div className="field">
                <label>{t("Album")}</label>
                <input placeholder={t("Album")} value={details.album} onChange={setField("album")} />
              </div>
              <div className="field">
                <label>{t("Year")}</label>
                <input placeholder={t("Year")} value={details.year} onChange={setField("year")} />
              </div>
              <div className="field">
                <label htmlFor="project-genre">{t("Genre")}</label>
                <input id="project-genre" placeholder={t("e.g. Rock")} value={details.genre || ""} onChange={setField("genre")} />
              </div>
              <div className="field">
                <label id="project-charter-label">{t("Charter")}</label>
                <div
                  className="field-static"
                  role="textbox"
                  aria-readonly="true"
                  aria-labelledby="project-charter-label"
                  title={t("Generated charts are credited to Autochart. Imported chart credits are preserved.")}
                >
                  <RichText value={details.charter || "Autochart"} />
                </div>
              </div>
            </div>
          </section>
        </BarPopover>

        <button
          className="bar-btn bar-save"
          onClick={handleSave}
          disabled={busy || !songId}
          title={songId ? t("Save this project") : t("Generate a chart first")}
        >
          {busyAction === "saving" ? t("Saving…") : t("Save")}
        </button>
      </div>
    </header>
  );
}
