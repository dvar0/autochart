export function isUnsupportedGenerationTarget(status = {}) {
  return status?.supportedPlatform === false && status?.platform !== "browser";
}
