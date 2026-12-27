// Rock Band 3 export pre-check in the renderer: the same chart assembly the
// desktop exporter uses, reporting which present parts lack difficulties.
import { delayChart } from "../../shared/chartDelay.js";
import { exportedVocals } from "../../shared/vocalsExport.js";
import { audioLeadInMs, versionLeadInMs } from "../../shared/projectFile.js";
import { withPartTracks } from "../../shared/partTracks.js";
import { missingRbDifficulties, rbPartDifficulties } from "../../shared/rbMidi.js";

export const RB_MISSING_DIFFICULTIES_CODE = "RB_MISSING_DIFFICULTIES";

// The chart version an export takes.
export function selectVersion(record, versionId) {
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const hasVersionCharts = versions.some((version) => version?.chart?.text);
  const requested = versionId ? versions.find((version) => version.id === versionId) : null;
  if (versionId && !requested && hasVersionCharts) return { version: null, chartText: "" };
  const activeId = record?.settings?.activeVersionId;
  const active = activeId ? versions.find((version) => version.id === activeId) : null;
  const fallback = versions.find((version) => version?.chart?.text);
  const version = requested || active || fallback || null;
  return { version, chartText: version?.chart?.text || record?.chart?.text || "" };
}

/** Missing Rock Band 3 difficulties per part, and the full part/difficulty map. */
export function rbMissingForRecord(record, versionId = null) {
  if (!record) return { missing: {}, parts: null };
  const { version, chartText: rawChartText } = selectVersion(record, versionId);
  if (!rawChartText) return { missing: {}, parts: null };
  const takeLeadInMs = versionLeadInMs(version);
  const leadInSilenceMs = audioLeadInMs(record, version || { meta: {} });
  const merged = withPartTracks(rawChartText, record, takeLeadInMs);
  const chartText = delayChart(merged.chartText, leadInSilenceMs - takeLeadInMs).chartText;
  const vocals = exportedVocals(record, chartText, leadInSilenceMs);
  const parts = rbPartDifficulties(chartText, { vocals });
  const missing = missingRbDifficulties(chartText, { vocals });
  return { missing, parts };
}
