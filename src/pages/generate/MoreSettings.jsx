import { useEffect, useRef } from "react";
import {
  BEAT_FINDERS,
  DEFAULT_GENERATION_CONTROLS,
  descriptorKnobsForGenerator,
  effectiveBeatFinder,
  generatorHasMdTiming,
  generatorHasNps,
  generatorMarksSolos,
  resolveNpsControl,
  TIMING_DETECTOR_OPTIONS,
  timingDetectorLabel,
} from "../../data/generationSettings.js";
import { beatThisPackFor, packDownloadSizes } from "../../data/generationCatalog.js";
import { I } from "../../icons.jsx";
import { t } from "../../i18n/index.js";
import { isWebApp } from "../../services/runtimeBridge.js";
import { installAssets } from "../../services/modelSetup.js";

const forceSoloInfo = () => t(
  "Only acts when the model places no solo on its own. It then starts one where it came closest to starting one and charts the rest of the song again from there, so generation takes longer for those songs. A forced solo can be less convincing than one the model found itself.",
);

function sameNumber(value, target) {
  const number = Number(value);
  return !Number.isFinite(number) || Math.abs(number - target) < 0.000001;
}

// Short labels for every More-settings value that differs from its default,
// so the console row can show the popover's state without opening it.
export function changedSettingsSummary(project) {
  const {
    generationControls: c,
    selectedPreset,
    partGenerator: selectedGenerator,
    usesSourceChartSync,
    projectDefaultTimingDetector,
  } = project;
  const items = [];
  if (projectDefaultTimingDetector && c.timingDetector !== projectDefaultTimingDetector) {
    items.push(timingDetectorLabel(c.timingDetector, { short: true }));
  }
  if (!usesSourceChartSync && generatorHasMdTiming(selectedGenerator) && c.beatFinder === "standard") {
    items.push(t("Standard beat finder"));
  }
  if (!usesSourceChartSync && c.timingSmoothing === false) items.push(t("Raw beats"));
  if (generatorMarksSolos(selectedGenerator)) {
    if (c.solos === false) items.push(t("No solos"));
    else if (c.forceSolo) items.push(t("Forced solo"));
  }
  if (!sameNumber(c.temperature, selectedPreset.temperature)) items.push(t("Temp {value}", { value: c.temperature }));
  if (!sameNumber(c.topP, selectedPreset.topP)) items.push(t("Top-p {value}", { value: c.topP }));
  const knobsSet = (selectedGenerator?.capabilities?.descriptorKnobs
    && descriptorKnobsForGenerator(selectedGenerator).some((knob) => (c[knob.key] ?? "auto") !== "auto"))
    || (generatorHasNps(selectedGenerator) && resolveNpsControl(c.nps) != null);
  if (knobsSet && !sameNumber(c.guidanceScale, Number(DEFAULT_GENERATION_CONTROLS.guidanceScale))) {
    items.push(t("Strength {value}", { value: c.guidanceScale }));
  }
  return items;
}

function Toggle({ on, onClick, disabled }) {
  return (
    <button
      type="button"
      className={"model-switch" + (on ? " on" : "")}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={on}
    >
      <span className="model-switch-knob" aria-hidden="true" />
    </button>
  );
}

function Row({ label, hint, info, children, disabled }) {
  return (
    <div className={"ms-row" + (disabled ? " is-off" : "")}>
      <div className="ms-row-label">
        <b>
          {label}
          {info && (
            <i className="ms-info" title={info} aria-label={info} role="img">
              <I.info />
            </i>
          )}
        </b>
        <small>{hint}</small>
      </div>
      <div className="ms-row-control">{children}</div>
    </div>
  );
}

// Everything that isn't on the console itself: separation, timing, solos and
// raw sampling. A compact popover hanging off the console's left edge. On
// guitar it keeps one fixed layout, so settings a model doesn't have are
// disabled, not hidden; on drums, bass or vocals it leaves out what that
// part's model doesn't read (solos, style strength). Esc or a click outside
// closes it.
export default function MoreSettings({ project }) {
  const {
    generationControls: c,
    setGenerationControls,
    updateGenerationControl,
    updateAdvancedNumberControl,
    partGenerator: selectedGenerator,
    selectedPreset,
    hasSourceChartSync,
    usesSourceChartSync,
    projectDefaultTimingDetector,
    setAdvancedSettingsOpen,
    stemPart,
  } = project;
  const onPart = Boolean(stemPart && stemPart !== "guitar");
  // These settings lock while the shown part's own run is on; other parts
  // stay editable. Separating and the other jobs lock the whole song.
  const lock = Boolean(project.partLocked?.(stemPart || "guitar"));
  const panelRef = useRef(null);

  const close = () => setAdvancedSettingsOpen(false);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") setAdvancedSettingsOpen(false);
    };
    const onPointer = (e) => {
      if (panelRef.current?.contains(e.target) || e.target.closest?.(".more-settings-row")) return;
      setAdvancedSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [setAdvancedSettingsOpen]);

  const marksSolos = generatorMarksSolos(selectedGenerator);
  const hasKnobs = Boolean(selectedGenerator?.capabilities?.descriptorKnobs);
  const npsSet = generatorHasNps(selectedGenerator) && resolveNpsControl(c.nps) != null;
  const knobsSet = npsSet || (hasKnobs
    && descriptorKnobsForGenerator(selectedGenerator).some((knob) => (c[knob.key] ?? "auto") !== "auto"));
  // Beat finder picks the automatic one; the Diffusion detector isn't a beat map of its own.
  const timingOptions = TIMING_DETECTOR_OPTIONS.filter((option) => !option.beatFinder && (!option.sourceChart || hasSourceChartSync));
  const hasMd = generatorHasMdTiming(selectedGenerator);
  const beatFinder = effectiveBeatFinder(c, selectedGenerator);
  // A newer model's Standard beat finder is Beat This, a download of its own
  // on the desktop: picking Standard starts it, and until it's in the run uses
  // Diffusion. (The browser fetches it with the first run that picks it.)
  const beatThisPackId = isWebApp() ? "" : beatThisPackFor(selectedGenerator?.id);
  const beatThisPack = beatThisPackId ? project.setupStatus?.scan?.packs?.find((pack) => pack.id === beatThisPackId) : null;
  const beatThisMissing = Boolean(beatThisPack && !beatThisPack.ready);
  const beatThisDownloading = Boolean(beatThisPackId && project.installingPacks?.includes(beatThisPackId));
  const pickBeatFinder = (id) => {
    updateGenerationControl("beatFinder", id);
    if (id === "standard" && beatThisMissing && beatThisPack.downloadable !== false && !beatThisDownloading) {
      installAssets(beatThisPackId).catch(() => {});
    }
  };
  const beatThisSize = beatThisPack ? packDownloadSizes(beatThisPack).own : "";
  const smoothingOn = c.timingSmoothing !== false;
  const changed = changedSettingsSummary(project);
  const hasStyle = hasKnobs || generatorHasNps(selectedGenerator);
  const showSolos = !onPart || marksSolos;
  const showStyleStrength = !onPart || hasStyle;

  const resetAll = () => {
    setGenerationControls((current) => ({
      ...current,
      temperature: selectedPreset.temperature.toFixed(2),
      topP: selectedPreset.topP.toFixed(2),
      guidanceScale: DEFAULT_GENERATION_CONTROLS.guidanceScale,
      timingDetector: projectDefaultTimingDetector,
      timingSmoothing: DEFAULT_GENERATION_CONTROLS.timingSmoothing,
      beatFinder: DEFAULT_GENERATION_CONTROLS.beatFinder,
      solos: DEFAULT_GENERATION_CONTROLS.solos,
      forceSolo: DEFAULT_GENERATION_CONTROLS.forceSolo,
    }));
  };

  return (
    <section ref={panelRef} className="more-settings" role="dialog" aria-label={t("More settings")}>
      <header className="ms-head">
        <h2>{t("More settings")}</h2>
        <button type="button" className="ms-reset" onClick={resetAll} disabled={lock || !changed.length}>
          {t("Reset")}
        </button>
        <button type="button" className="ms-close" onClick={close} aria-label={t("Close more settings")} title={t("Close (Esc)")}>
          <I.plus />
        </button>
      </header>

      <div className="ms-body">
        <div className="ms-group">
          <h3>{t("Timing")}</h3>
          <Row label={t("Beat map")} hint={usesSourceChartSync ? t("Taken from the imported chart") : t("Found from the audio")}>
            <select
              value={c.timingDetector}
              onChange={(e) => updateGenerationControl("timingDetector", e.target.value)}
              disabled={lock || timingOptions.length < 2}
            >
              {timingOptions.map((option) => (
                <option key={option.id} value={option.id}>{t(option.name)}</option>
              ))}
            </select>
          </Row>
          <Row
            label={t("Beat finder")}
            hint={!hasMd
              ? t("Comes with a newer model's download")
              : usesSourceChartSync
                ? t("Not used with the imported chart")
                : beatFinder === "diffusion"
                  ? t("Newer, slower on a CPU")
                  : beatThisDownloading
                    ? t("Downloading Beat This…")
                    : beatThisMissing
                      ? beatThisPack.downloadable === false
                        ? t("Beat This can't be downloaded yet, so Diffusion runs")
                        : beatThisSize
                          ? t("Beat This isn't downloaded ({size}), so Diffusion runs", { size: beatThisSize })
                          : t("Beat This isn't downloaded, so Diffusion runs")
                      : t("Faster, the one older models use")}
            disabled={!hasMd || usesSourceChartSync}
          >
            <div className="segmented ms-segmented" role="radiogroup" aria-label={t("Beat finder")}>
              {BEAT_FINDERS.map((finder) => (
                <button
                  key={finder.id}
                  type="button"
                  role="radio"
                  className={beatFinder === finder.id ? "active" : ""}
                  aria-checked={beatFinder === finder.id}
                  onClick={() => pickBeatFinder(finder.id)}
                  disabled={lock || !hasMd || usesSourceChartSync}
                >
                  {t(finder.name)}
                </button>
              ))}
            </div>
          </Row>
          <Row
            label={t("Smoothing")}
            hint={usesSourceChartSync ? t("The imported chart is already steady") : t("Steadies the beat spacing")}
            disabled={usesSourceChartSync}
          >
            <Toggle
              on={smoothingOn && !usesSourceChartSync}
              onClick={() => updateGenerationControl("timingSmoothing", !smoothingOn)}
              disabled={lock || usesSourceChartSync}
            />
          </Row>
        </div>

        {showSolos && (
          <div className="ms-group">
            <h3>{t("Solos")}</h3>
            <Row
              label={t("Mark solos")}
              hint={marksSolos ? t("Where the model hears one") : t("This model doesn't mark solos")}
              disabled={!marksSolos}
            >
              <Toggle
                on={marksSolos && c.solos !== false}
                onClick={() => updateGenerationControl("solos", c.solos === false)}
                disabled={lock || !marksSolos}
              />
            </Row>
            <Row
              label={t("Force a solo")}
              hint={t("Adds one if the model found none")}
              info={forceSoloInfo()}
              disabled={!marksSolos || c.solos === false}
            >
              <Toggle
                on={marksSolos && c.solos !== false && Boolean(c.forceSolo)}
                onClick={() => updateGenerationControl("forceSolo", !c.forceSolo)}
                disabled={lock || !marksSolos || c.solos === false}
              />
            </Row>
          </div>
        )}

        <div className="ms-group">
          <h3>{t("Sampling")}</h3>
          <Row label={t("Temperature")} hint={t("Higher is more varied")}>
            <input
              inputMode="decimal"
              value={c.temperature}
              disabled={lock}
              onChange={(e) => updateAdvancedNumberControl("temperature", e.target.value)}
              aria-label={t("Temperature")}
            />
          </Row>
          <Row label="Top-p" hint={t("Lower is safer")}>
            <input
              inputMode="decimal"
              value={c.topP}
              disabled={lock}
              onChange={(e) => updateAdvancedNumberControl("topP", e.target.value)}
              aria-label="Top-p"
            />
          </Row>
          {showStyleStrength && (
            <Row
              label={t("Style strength")}
              hint={!hasStyle ? t("This model has no style") : knobsSet ? t("How hard style is pushed") : t("Set a style first")}
              disabled={!knobsSet}
            >
              <input
                inputMode="decimal"
                value={c.guidanceScale}
                disabled={lock || !knobsSet}
                onChange={(e) => updateAdvancedNumberControl("guidanceScale", e.target.value)}
                aria-label={t("Style strength")}
              />
            </Row>
          )}
        </div>
      </div>
    </section>
  );
}
