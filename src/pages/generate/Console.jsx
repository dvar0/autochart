import {
  descriptorKnobsForGenerator,
  DRUM_FLAG_FIELDS,
  formatNps,
  generatorHasDrumFlags,
  generatorHasNps,
  generatorMarksSolos,
  GENERATION_DIFFICULTIES,
  GENERATION_PRESETS,
  NPS_MAX,
  NPS_MIN,
  NPS_STEP,
  resolveNpsControl,
} from "../../data/generationSettings.js";
import { I } from "../../icons.jsx";
import ProgressRing from "../../components/ProgressRing.jsx";
import GenerationProgress from "./GenerationProgress.jsx";
import StyleFader, { KNOB_COLORS } from "./StyleFader.jsx";
import { changedSettingsSummary } from "./MoreSettings.jsx";
import WorkTabs from "./WorkTabs.jsx";
import { LyricsField } from "./vocals/LyricSets.jsx";
import { PART_BY_ID, isBetaGenerator } from "../../data/modelFamilies.js";
import { t } from "../../i18n/index.js";
import { generatorDifficultyIds } from "../../services/projectRun.js";

// Where the NPS stepper starts from auto: about what charts of each
// difficulty average.
const NPS_START = { easy: 2, medium: 3, hard: 4.5, expert: 6 };

// Notes-per-second target: Auto (the model decides) or a number the stepper
// moves in the model's 0.5 steps. Typing any number in 1-12 works too.
function NpsField({ generator, value, difficulty, disabled, onChange }) {
  const on = generatorHasNps(generator);
  const target = resolveNpsControl(value);
  const auto = target == null;
  const step = (direction) => {
    const from = auto ? NPS_START[difficulty] ?? 6 : target;
    const next = auto ? from : Math.round((from + direction * NPS_STEP) / NPS_STEP) * NPS_STEP;
    onChange(formatNps(Math.max(NPS_MIN, Math.min(NPS_MAX, next))));
  };
  return (
    <div className={"variant-field generation-field lead-in-field nps-field" + (on ? "" : " is-off")}>
      <div className="lead-in-label">
        <label htmlFor="nps-target">{t("Notes per second")}</label>
        <small>{!on ? t("Not on this model") : auto ? t("The model decides") : t("Chart average")}</small>
      </div>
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
            disabled={disabled || !on || (!auto && target >= NPS_MAX)}
            aria-label={t("More notes per second")}
          >
            +
          </button>
        </div>
      </div>
    </div>
  );
}

// The drum model's prompt flags: whether the generated part marks ghost notes
// and accents, fills, and rolls and swells. Each is Off / On / Auto (the model
// decides), like the notes-per-second target. Only a drums model that reads
// them (capabilities.drumFlags) shows these.
function DrumFlagField({ values, disabled, onChange }) {
  return (
    <div className="variant-field generation-field flag-field" role="group" aria-label={t("Drum marks")}>
      <div className="field-line">
        <label>{t("Drum marks")}</label>
      </div>
      {DRUM_FLAG_FIELDS.map((field) => {
        const value = values[field.key] ?? "auto";
        const label = t(field.label);
        return (
          <div className="flag-row" key={field.key}>
            <span>{label}</span>
            <div className="segmented" role="radiogroup" aria-label={label}>
              {["off", "on", "auto"].map((state) => (
                <button
                  key={state}
                  type="button"
                  role="radio"
                  className={value === state ? "active" : ""}
                  aria-checked={value === state}
                  onClick={() => onChange(field.key, state)}
                  disabled={disabled}
                >
                  {t(state === "off" ? "Off" : state === "on" ? "On" : "Auto")}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// The right rail: what to make (model, difficulty), how loose (sampling, style,
// seed), lead-in, then a one-line summary of everything else, which lives in
// the More settings sheet. Generations and final assembly live in the takes
// deck, not here. On drums, bass or vocals the same rail runs that part's
// model and shows only what that model reads: lead-in always, sampling and
// seed unless the model writes its one best guess (capabilities.sampling
// false), difficulty when it has a choice, style and NPS where it has them
// (bass does, drums and vocals don't), and the drum prompt flags where the
// model reads them. Vocals add the song's lyrics and their language. Guitar
// keeps one fixed layout, since its models switch in place: a setting one
// lacks is disabled there.
export default function Console({ project, parts = null }) {
  const onPart = Boolean(parts && !parts.isGuitar);
  const part = onPart ? parts.part : "guitar";
  const partGenerator = onPart ? project.partGenerators?.[part] || null : null;
  const partText = PART_BY_ID[part];
  const onVocals = part === "vocals";
  const noPartModel = onPart ? t(partText.noModel) : "";
  const {
    hasMedia,
    busyAction,
    statusMsg,
    engineError,
    modelsLoading,
    selectedGeneratorLabel,
    downloadSelectedModel,
    selectableGenerators,
    selectGenerator,
    supportedDifficultyIds,
    selectedPreset,
    generationControls,
    usesSourceChartSync,
    setGenerationControls,
    updateGenerationControl,
    updateAdvancedNumberControl,
    applyGenerationPreset,
    advancedSettingsOpen,
    setAdvancedSettingsOpen,
    reusedSettingsMatch,
    randomSeedValue,
    genRun,
    handleGenerate,
    handleStopGenerate,
    liteOffer,
    liteSwitch,
    switchToLite,
    keepSeparating,
    sourceAudioFile,
  } = project;
  // What Generate runs: the picked guitar model, or the part's model.
  const selectedGenerator = onPart ? partGenerator : project.selectedGenerator;
  const selectedGeneratorSetup = onPart ? partGenerator?.setup || null : project.selectedGeneratorSetup;
  const generatorId = onPart ? partGenerator?.id || "" : project.generatorId;
  // This part's model download offer (desktop): the part's own model when it's
  // not on this computer yet, so every part's Generate can start its download.
  // A part with no model at all (vocals on timed lyrics) has no generator and
  // no offer.
  const modelDownload = project.modelDownloadFor ? project.modelDownloadFor(part) : (onPart ? null : project.modelDownload);
  const reusedFrom = onPart ? null : project.reusedFrom;

  const generating = busyAction === "generating";
  const stopping = Boolean(genRun?.stopping);
  // This part's run on the stage, its turn in the queue, another part's run.
  const runningHere = generating && genRun && !genRun.finishedAt && project.runningPart === part;
  const queued = Boolean(project.partQueuePlace?.(part));
  const anotherRunning = generating && !runningHere;
  // A part's settings lock while its own run is on; other parts' consoles
  // stay usable. Separating, saving and the other jobs lock everything.
  const lock = Boolean(project.partLocked?.(part));
  const busyElsewhere = Boolean(busyAction) && busyAction !== "generating";

  const difficultyIds = onPart ? generatorDifficultyIds(partGenerator) : supportedDifficultyIds;
  const visibleDifficulties = GENERATION_DIFFICULTIES.filter((option) =>
    difficultyIds?.includes(option.id)
  );
  const hasKnobs = Boolean(selectedGenerator?.capabilities?.descriptorKnobs);
  const styleKnobs = descriptorKnobsForGenerator(selectedGenerator);
  const allKnobsAuto = styleKnobs.every((knob) => (generationControls[knob.key] ?? "auto") === "auto");
  // A part with no model has nothing for these settings to steer.
  const partModel = !onPart || Boolean(partGenerator);
  const showDifficulty = !onPart || (partModel && visibleDifficulties.length > 1);
  const showStyle = !onPart || hasKnobs;
  const showNps = !onPart || generatorHasNps(selectedGenerator);
  const showDrumFlags = onPart && part === "drums" && generatorHasDrumFlags(selectedGenerator);
  const showSampling = !onPart || (partModel && selectedGenerator?.capabilities?.sampling !== false);
  const generatorChoices = selectableGenerators || [];
  const partChoices = onPart ? project.partGeneratorChoicesFor?.(part) || [] : [];
  const changed = changedSettingsSummary(project);
  // The browser version downloads a model the first time it runs; Generate
  // says so, with the size, until it's in the browser.
  const pendingDownloadMb = selectedGeneratorSetup?.ready && selectedGeneratorSetup.downloaded === false
    ? selectedGeneratorSetup.downloadMb || 0
    : null;
  // ...and when it won't fit on this device, says that instead and holds
  // Generate until there's room (Settings can remove models).
  const spaceShort = selectedGeneratorSetup?.spaceShort || null;
  // What keeps this part from running at all, whatever the queue is doing.
  const generateReason = modelsLoading
    ? t("Checking models…")
    : !sourceAudioFile
    ? t("Choose a media file first.")
    : !generatorId
      ? onPart
        ? t(partText.noModelInstalled)
        : t("The chart generation engine is unavailable.")
      : selectedGeneratorSetup?.ready === false
        ? selectedGeneratorSetup.message || t("Download the model in Settings.")
        : spaceShort
          ? t("Not enough space on this device: the model needs {needed} MB, about {free} MB is free.", { needed: spaceShort.neededMb, free: spaceShort.freeMb })
          : "";
  const generateDisabledReason = runningHere
    ? stopping
      ? t("Stopping the current generation.")
      : t("Stop the current generation.")
    : queued
      ? ""
      : busyElsewhere
        ? t("Wait for the current generation operation to finish.")
        : modelDownload
          ? modelDownload.downloadable === false
            ? t("Not available to download yet.")
            : modelDownload.waiting ? t("Another model is downloading.") : ""
          : generateReason;
  const queuePart = () => project.queuePartRun(part, onVocals ? parts.lyrics.forModel : null);

  return (
    <aside className="console-rail">
      <WorkTabs project={project} part={part} />
      <section className="rail-sec">
        {!hasMedia ? (
          <ol className="console-steps">
            <li className="console-step">
              <span className="step-num">1</span>
              <div>
                <b>{t("Add media")}</b>
                <small>{t("Drop a song, video or song folder on the stage.")}</small>
              </div>
            </li>
            <li className="console-step">
              <span className="step-num">2</span>
              <div>
                <b>{t("Pick settings")}</b>
                <small>{t("Model, difficulty, and style.")}</small>
              </div>
            </li>
            <li className="console-step">
              <span className="step-num">3</span>
              <div>
                <b>{t("Generate")}</b>
                <small>{t("Takes appear below.")}</small>
              </div>
            </li>
          </ol>
        ) : (
          <>
            <div className="model-plate">
              <div className="model-plate-top">
                {modelsLoading ? (
                  <div className="model-plate-name">{t("Checking models…")}</div>
                ) : onPart ? (
                  partChoices.length > 1 ? (
                    <label className="model-plate-picker">
                      <select
                        className="model-plate-name"
                        value={partGenerator?.id || ""}
                        onChange={(e) => project.selectPartGenerator(part, e.target.value)}
                        disabled={lock}
                        aria-label={t("{part} model", { part: t(partText.label) })}
                      >
                        {partChoices.map((generator) => (
                          <option key={generator.id} value={generator.id}>{generator.label}</option>
                        ))}
                      </select>
                      <I.chev />
                    </label>
                  ) : (
                    <div className="model-plate-name">{partGenerator?.label || noPartModel}</div>
                  )
                ) : generatorChoices.length > 1 ? (
                  <label className="model-plate-picker">
                    <select
                      className="model-plate-name"
                      value={selectedGenerator?.id || ""}
                      onChange={(e) => selectGenerator(e.target.value)}
                      disabled={lock}
                      aria-label={t("Chart model")}
                    >
                      {generatorChoices.map((generator) => (
                        <option key={generator.id} value={generator.id}>
                          {generator.label}{isBetaGenerator(generator.id) ? ` · ${t("Beta")}` : ""}
                        </option>
                      ))}
                    </select>
                    <I.chev />
                  </label>
                ) : (
                  <div className="model-plate-name">{selectedGeneratorLabel}</div>
                )}
              </div>
              {!modelsLoading && selectedGeneratorSetup && !selectedGeneratorSetup.ready && (
                <div className="model-plate-warning">{modelDownload?.message || selectedGeneratorSetup.message}</div>
              )}
            </div>

            {onVocals && (
              <LyricsField lyrics={parts.lyrics} disabled={lock} />
            )}

            {showDifficulty && (
              <div className="variant-field generation-field">
                <div className="field-line">
                  <label>{t("Difficulty")}</label>
                  {visibleDifficulties.length === 1 && <small>{t("Set by this model")}</small>}
                </div>
                <div className="difficulty-segments" role="radiogroup" aria-label={t("Chart difficulty")}>
                  {visibleDifficulties.map((option) => (
                    <button
                      key={option.id}
                      className={
                        `diff-seg tone-${option.tone}` +
                        (generationControls.difficulty === option.id ? " active" : "")
                      }
                      onClick={() => updateGenerationControl("difficulty", option.id)}
                      disabled={lock}
                      role="radio"
                      aria-checked={generationControls.difficulty === option.id}
                    >
                      {t(option.name)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {showSampling && (
              <div className="variant-field generation-field">
                <div className="field-line">
                  <label>{t("Sampling")}</label>
                  <small>{t(selectedPreset.summary)}</small>
                </div>
                <div className="preset-grid">
                  {GENERATION_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      className={generationControls.presetId === preset.id ? "active" : ""}
                      onClick={() => applyGenerationPreset(preset.id)}
                      disabled={lock}
                    >
                      <b>{t(preset.name)}</b>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {showStyle && (
              <div className={"variant-field generation-field style-field" + (hasKnobs ? "" : " is-off")}>
                <div className="field-line">
                  <label>{t("Style")}</label>
                  {hasKnobs ? (
                    <button
                      type="button"
                      className="field-link"
                      onClick={() =>
                        setGenerationControls((current) => ({
                          ...current,
                          ...Object.fromEntries(styleKnobs.map((knob) => [knob.key, "auto"])),
                        }))
                      }
                      disabled={lock || allKnobsAuto}
                    >
                      {t("All auto")}
                    </button>
                  ) : (
                    <small>{t("Not on this model")}</small>
                  )}
                </div>
                <div className="style-faders" style={{ "--knob-count": styleKnobs.length }}>
                  {styleKnobs.map((knob, index) => (
                    <StyleFader
                      key={knob.id}
                      knob={knob}
                      color={KNOB_COLORS[index % KNOB_COLORS.length]}
                      raw={hasKnobs ? generationControls[knob.key] ?? "auto" : "auto"}
                      disabled={lock || !hasKnobs}
                      onChange={(value) => updateGenerationControl(knob.key, value)}
                    />
                  ))}
                </div>
              </div>
            )}

            {showNps && (
              <NpsField
                generator={selectedGenerator}
                value={generationControls.nps}
                difficulty={generationControls.difficulty}
                disabled={lock}
                onChange={(value) => updateGenerationControl("nps", value)}
              />
            )}

            {showDrumFlags && (
              <DrumFlagField
                values={generationControls}
                disabled={lock}
                onChange={(key, value) => updateGenerationControl(key, value)}
              />
            )}

            {showSampling && (
              <div className="variant-field generation-field">
                <div className="field-line">
                  <label>{t("Seed")}</label>
                </div>
                <div className="seed-row">
                  <div className="seed-mode">
                    <button
                      className={generationControls.seedMode === "random" ? "active" : ""}
                      onClick={() => setGenerationControls((current) => ({ ...current, seedMode: "random", seed: "" }))}
                      disabled={lock}
                    >
                      {t("Random")}
                    </button>
                    <button
                      className={generationControls.seedMode === "fixed" ? "active" : ""}
                      onClick={() =>
                        setGenerationControls((current) => ({
                          ...current,
                          seedMode: "fixed",
                          seed: current.seed || randomSeedValue(),
                        }))
                      }
                      disabled={lock}
                    >
                      {t("Fixed")}
                    </button>
                  </div>
                  <input
                    inputMode="numeric"
                    value={generationControls.seed}
                    placeholder={generationControls.seedMode === "random" ? t("random") : t("Seed")}
                    disabled={lock || generationControls.seedMode === "random"}
                    onChange={(e) => updateGenerationControl("seed", e.target.value.replace(/[^\d-]/g, ""))}
                    aria-label={t("Variation seed")}
                  />
                  <button
                    className="seed-spark"
                    onClick={() =>
                      setGenerationControls((current) => ({
                        ...current,
                        seedMode: "fixed",
                        seed: randomSeedValue(),
                      }))
                    }
                    disabled={lock}
                    title={t("Pick fixed seed")}
                    aria-label={t("Pick fixed seed")}
                  >
                    <I.spark />
                  </button>
                </div>
              </div>
            )}

            <div className="variant-field generation-field lead-in-field">
              <div className="lead-in-label">
                <label>{t("Lead-in silence")}</label>
                <small>{usesSourceChartSync ? t("Set by the imported chart") : t("Added before the song")}</small>
              </div>
              <div className="lead-in-row">
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  max="30"
                  step="0.5"
                  value={generationControls.leadInSilenceSeconds ?? "0"}
                  placeholder="0"
                  disabled={lock || usesSourceChartSync}
                  onChange={(e) => updateAdvancedNumberControl("leadInSilenceSeconds", e.target.value)}
                  aria-label={t("Lead-in silence seconds")}
                />
                <span>s</span>
              </div>
            </div>

            <button
              type="button"
              className={"more-settings-row" + (advancedSettingsOpen ? " open" : "")}
              onClick={() => setAdvancedSettingsOpen((open) => !open)}
              aria-expanded={advancedSettingsOpen}
            >
              <I.gear />
              <span className="more-settings-text">
                <b>{t("More settings")}</b>
                <small title={changed.join(" · ")}>{changed.length ? changed.join(" · ") : generatorMarksSolos(selectedGenerator) || !onPart ? t("Timing, solos, sampling") : t("Timing, sampling")}</small>
              </span>
              <I.chevRight />
            </button>

            <div className="generation-actions">
              <button
                className={
                  "gen-cta" +
                  (!sourceAudioFile && !runningHere && !queued && !modelDownload ? " needs-input" : "") +
                  (runningHere ? " is-stop" : "")
                }
                onClick={
                  runningHere
                    ? handleStopGenerate
                    : queued
                      ? () => project.removeFromPartQueue(part)
                      : modelDownload
                        ? () => (project.downloadModel ? project.downloadModel(modelDownload.packId) : downloadSelectedModel())
                        : anotherRunning
                          ? queuePart
                          : onPart
                            ? () => handleGenerate({ part, partSlots: parts.slotsByPart[part], lyrics: onVocals ? parts.lyrics.forModel : null })
                            : () => handleGenerate()
                }
                disabled={
                  runningHere
                    ? stopping
                    : queued
                      ? false
                      : modelDownload
                        ? busyElsewhere || modelDownload.installing || modelDownload.waiting || modelDownload.downloadable === false
                        : busyElsewhere || Boolean(generateReason)
                }
                aria-describedby="generate-cta-reason"
                title={generateDisabledReason
                  || (modelDownload ? modelDownload.action
                    : queued ? t("Remove from the queue")
                    : anotherRunning ? t("Add to the queue")
                    : t("Generate a chart"))}
              >
                {!modelsLoading && !generatorId && !runningHere && !queued ? (
                  onPart ? noPartModel : t("Engine unavailable")
                ) : modelDownload?.installing && !runningHere && !queued ? (
                  <>
                    <ProgressRing value={modelDownload.percent} /> {modelDownload.percent != null ? t("Downloading {percent}%", { percent: modelDownload.percent }) : t("Downloading…")}
                  </>
                ) : modelDownload && !runningHere && !queued ? (
                  <>
                    <I.download /> {modelDownload.action}{modelDownload.size ? ` · ${modelDownload.size}` : ""}
                  </>
                ) : runningHere ? (
                  stopping ? (
                    <>
                      <span className="cta-spinner" aria-hidden="true" /> {t("Stopping…")}
                    </>
                  ) : (
                    <>
                      <I.close /> {t("Stop")}
                    </>
                  )
                ) : queued ? (
                  <>
                    <I.close /> {t("Remove from the queue")}
                  </>
                ) : selectedGeneratorSetup?.ready === false ? (
                  t("Setup required")
                ) : anotherRunning ? (
                  <>
                    <I.plus /> {t("Add to the queue")}
                  </>
                ) : pendingDownloadMb != null ? (
                  <>
                    <I.boltFill /> {t("Download and generate")}{pendingDownloadMb ? ` · ${pendingDownloadMb} MB` : ""}
                  </>
                ) : (
                  <>
                    <I.boltFill /> {t(partText.generate)}
                  </>
                )}
              </button>
              <span id="generate-cta-reason" className="sr-only">{generateDisabledReason}</span>
              <div className={"reused-line" + (reusedFrom || spaceShort ? "" : " is-empty")} aria-live="polite">
                {!reusedFrom && spaceShort && !runningHere && !queued && (
                  <span className="reused-name is-warn" title={generateDisabledReason}>
                    <I.download /> {t("Needs {needed} MB, about {free} MB free. Remove models in Settings.", { needed: spaceShort.neededMb, free: spaceShort.freeMb })}
                  </span>
                )}
                {reusedFrom && (
                  <>
                    <span className="version-badge">{reusedFrom.badge}</span>
                    <span className="reused-name" title={reusedFrom.name}>
                      {reusedSettingsMatch
                        ? t("Same settings as {take}", { take: reusedFrom.name })
                        : t("Based on {take}", { take: reusedFrom.name })}
                    </span>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      {genRun && (
        <section className="rail-sec">
          <GenerationProgress
            run={genRun}
            liteOffer={liteOffer}
            liteSwitch={liteSwitch}
            onSwitchToLite={switchToLite}
            onKeepSeparating={keepSeparating}
          />
          {project.canRetryUsingCpu?.(part) && (
            <div className="rail-toast" role="alert">
              <p>{t("Hardware acceleration failed. Try the same song and options using CPU.")}</p>
              <button type="button" className="btn" onClick={() => project.handleRetryUsingCpu(part)}>{t("Retry using CPU")}</button>
            </div>
          )}
        </section>
      )}

      {(engineError || (statusMsg && busyAction !== "generating")) && (
        <div className="rail-toast">{statusMsg || engineError}</div>
      )}
    </aside>
  );
}
