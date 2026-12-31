import { useEffect, useRef } from "react";
import {
  BEAT_FINDERS,
  chartNps,
  DEFAULT_GENERATION_CONTROLS,
  descriptorKnobsForGenerator,
  effectiveBeatFinder,
  formatNps,
  generatorHasMdTiming,
  generatorHasNps,
  generatorMarksSolos,
  NPS_MAX,
  NPS_MIN,
  NPS_STEP,
  resolveNpsControl,
  getGenerationPreset,
  guidanceScaleValue,
  typedGuidanceScale,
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

const swapCymbalsInfo = () => t(
  "Writes blue cymbals on green and green ones on blue in the next charts. Toms stay, except one hit together with a swapped cymbal of its color, which takes the other color.",
);

function sameNumber(value, target) {
  const number = Number(value);
  return !Number.isFinite(number) || Math.abs(number - target) < 0.000001;
}

// Same, but a value that isn't a finished number (empty, or half a decimal)
// counts as not the same, so a field being typed in doesn't snap back.
function sameTypedNumber(value, target) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const number = Number(text);
  return Number.isFinite(number) && Math.abs(number - target) < 0.000001;
}

// The NPS stepper's start from Auto with no take to lean on: about what
// charts of each difficulty average.
const NPS_START = { easy: 2, medium: 3, hard: 4.5, expert: 6 };

// Notes-per-second target: Auto (the model decides) or a number the stepper
// moves in the model's 0.5 steps. Typing any number in 1-12 works too. From
// Auto the stepper leans on the selected take's density: + goes to the first
// step above it, − to the first step below, and + stops a note per second
// above the take, since the model handles going denser poorly.
function NpsField({ generator, value, difficulty, baseline, disabled, onChange }) {
  const on = generatorHasNps(generator);
  const target = resolveNpsControl(value);
  const auto = target == null;
  // The first NPS_STEP multiple strictly above (or below) a density. The
  // epsilon keeps a density a hair off a step from tripping the edge.
  const stepAbove = (density) => (Math.floor(density / NPS_STEP + 0.000001) + 1) * NPS_STEP;
  const stepBelow = (density) => (Math.ceil(density / NPS_STEP - 0.000001) - 1) * NPS_STEP;
  // Where a step lands, clamped: the buttons' disabled checks read the same
  // value they would move to.
  const nextValue = (direction) => {
    const next = !auto
      ? Math.round((target + direction * NPS_STEP) / NPS_STEP) * NPS_STEP
      : baseline != null
        ? direction > 0 ? stepAbove(baseline) : stepBelow(baseline)
        : NPS_START[difficulty] ?? 6;
    return Math.max(NPS_MIN, Math.min(NPS_MAX, next));
  };
  const step = (direction) => onChange(formatNps(nextValue(direction)));
  const diff = !auto && baseline != null ? target - baseline : null;
  const hint = !on
    ? t("Not on this model")
    : baseline != null
      ? (
        <>
          {t("This take")}{" "}
          <b className="ms-nps-num">{formatNps(baseline)}</b>
          {diff != null && Math.abs(diff) > 0.000001 && (
            <b className={"ms-nps-diff " + (diff < 0 ? "is-below" : "is-above")}>
              {diff < 0 ? "−" : "+"}{formatNps(Math.abs(diff))}
            </b>
          )}
        </>
      )
      : auto
        ? t("The model decides")
        : t("Chart average");
  return (
    <Row label={t("Target")} hint={hint} disabled={!on}>
      <div className="nps-control">
        <button
          type="button"
          className={"nps-auto" + (auto && on ? " active" : "")}
          onClick={() => onChange("auto")}
          disabled={disabled || !on}
          aria-pressed={auto && on}
        >
          {t("Auto")}
        </button>
        <div className={"nps-stepper" + (auto || !on ? " is-auto" : "")}>
          <button
            type="button"
            onClick={() => step(-1)}
            disabled={disabled || !on || (!auto && target <= NPS_MIN)}
            aria-label={t("Fewer notes per second")}
          >
            −
          </button>
          <input
            id="nps-target"
            inputMode="decimal"
            value={on && !auto ? value : ""}
            placeholder="–"
            disabled={disabled || !on}
            onChange={(e) => onChange(e.target.value.replace(/[^\d.]/g, "") || "auto")}
            onBlur={() => onChange(auto ? "auto" : formatNps(target))}
            aria-label={t("Notes per second target")}
          />
          <button
            type="button"
            onClick={() => step(1)}
            disabled={
              disabled || !on || (!auto && target >= NPS_MAX)
              || (baseline != null && nextValue(1) > baseline + 1 + 0.000001)
            }
            aria-label={t("More notes per second")}
          >
            +
          </button>
        </div>
      </div>
    </Row>
  );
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
    stemPart,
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
  if (stemPart === "drums" && c.swapCymbals) items.push(t("Cymbals swapped"));
  // NPS is the guitar's control: a target counts here only on the guitar.
  const npsTarget = (!stemPart || stemPart === "guitar") && generatorHasNps(selectedGenerator)
    ? resolveNpsControl(c.nps)
    : null;
  if (npsTarget != null) items.push(t("{value} NPS", { value: formatNps(npsTarget) }));
  // Drums sample with their own preset table's numbers: on drums, a value
  // equal to either the shared or the drums preset's counts as unchanged.
  const drumsPreset = stemPart === "drums" ? getGenerationPreset(c.presetId, "drums") : null;
  if (!sameNumber(c.temperature, selectedPreset.temperature) && !(drumsPreset && sameNumber(c.temperature, drumsPreset.temperature))) {
    items.push(t("Temp {value}", { value: c.temperature }));
  }
  if (!sameNumber(c.topP, selectedPreset.topP) && !(drumsPreset && sameNumber(c.topP, drumsPreset.topP))) {
    items.push(t("Top-p {value}", { value: c.topP }));
  }
  const knobsSet = (selectedGenerator?.capabilities?.descriptorKnobs
    && descriptorKnobsForGenerator(selectedGenerator).some((knob) => (c[knob.key] ?? "auto") !== "auto"))
    || npsTarget != null;
  // Auto picks the strength from what the run sets; only a typed number shows.
  if (knobsSet && typedGuidanceScale(c) != null) {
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

// Everything that isn't on the console itself: separation, timing, solos,
// the guitar's notes-per-second target, and raw sampling. A compact popover
// hanging off the console's left edge. On guitar it keeps one fixed layout,
// so settings a model doesn't have are disabled, not hidden; on drums, bass
// or vocals it leaves out what that part's model doesn't read (solos, style
// strength, NPS). Esc or a click outside closes it.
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
  // NPS is the guitar's: the selected take's own density is its reference.
  const npsSet = !onPart && generatorHasNps(selectedGenerator) && resolveNpsControl(c.nps) != null;
  const selectedTakeNps = !onPart ? chartNps(project.selectedSingleVersion?.track?.notes) : null;
  const styleKnobsSet = hasKnobs
    && descriptorKnobsForGenerator(selectedGenerator).some((knob) => (c[knob.key] ?? "auto") !== "auto");
  const knobsSet = npsSet || styleKnobsSet;
  // Style strength on auto: the field shows the number the run would use.
  const guidanceTyped = typedGuidanceScale(c);
  const guidancePlaceholder = String(guidanceScaleValue({}, { knobsActive: styleKnobsSet, npsSet }));
  // Drums sample with their own preset table's numbers; the fields show
  // those unless the controls hold a value the user typed (one off the
  // shared preset's, which is what the controls carry until then).
  const drumsSampling = stemPart === "drums";
  const drumsPreset = getGenerationPreset(c.presetId, "drums");
  const temperatureValue = drumsSampling && sameTypedNumber(c.temperature, selectedPreset.temperature)
    ? drumsPreset.temperature.toFixed(2)
    : c.temperature;
  const topPValue = drumsSampling && sameTypedNumber(c.topP, selectedPreset.topP)
    ? drumsPreset.topP.toFixed(2)
    : c.topP;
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
      nps: DEFAULT_GENERATION_CONTROLS.nps,
      solos: DEFAULT_GENERATION_CONTROLS.solos,
      forceSolo: DEFAULT_GENERATION_CONTROLS.forceSolo,
      // only shown, and so only reset, on drums
      ...(stemPart === "drums" ? { swapCymbals: DEFAULT_GENERATION_CONTROLS.swapCymbals } : {}),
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

        {stemPart === "drums" && (
          <div className="ms-group">
            <h3>{t("Cymbals")}</h3>
            <Row
              label={t("Swap blue and green")}
              hint={t("For a kit with the ride on the right")}
              info={swapCymbalsInfo()}
            >
              <Toggle
                on={Boolean(c.swapCymbals)}
                onClick={() => updateGenerationControl("swapCymbals", !c.swapCymbals)}
                disabled={lock}
              />
            </Row>
          </div>
        )}

        {!onPart && (
          <div className="ms-group">
            <h3>{t("Notes per second")}</h3>
            <NpsField
              generator={selectedGenerator}
              value={c.nps}
              difficulty={c.difficulty}
              baseline={selectedTakeNps}
              disabled={lock}
              onChange={(value) => updateGenerationControl("nps", value)}
            />
          </div>
        )}

        <div className="ms-group">
          <h3>{t("Sampling")}</h3>
          <Row label={t("Temperature")} hint={t("Higher is more varied")}>
            <input
              inputMode="decimal"
              value={temperatureValue}
              disabled={lock}
              onChange={(e) => updateAdvancedNumberControl("temperature", e.target.value)}
              aria-label={t("Temperature")}
            />
          </Row>
          <Row label="Top-p" hint={t("Lower is safer")}>
            <input
              inputMode="decimal"
              value={topPValue}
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
                value={guidanceTyped == null ? "" : c.guidanceScale}
                placeholder={guidancePlaceholder}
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
