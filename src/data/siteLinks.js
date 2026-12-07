// Where the app links out to: the hub site, the code, the privacy page that
// lists what the usage counts send, and the tip jar.
// VITE_AUTOCHART_HUB_URL points them at another copy of the hub (a preview).
const HUB = (import.meta.env?.VITE_AUTOCHART_HUB_URL || "https://autochart.org").replace(/\/+$/, "");

export const SITE_LINKS = Object.freeze({
  hub: HUB || "/",
  repo: "https://github.com/dvar0/autochart",
  issues: "https://github.com/dvar0/autochart/issues",
  docs: `${HUB}/docs`,
  privacy: `${HUB}/privacy`,
  tips: "https://ko-fi.com/dvaro",
});
