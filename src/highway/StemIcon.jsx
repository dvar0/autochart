// A stem's mark: the live board's drawings, plus the stems it has none for.
import { STEM_ICONS } from "../pages/generate/LiveScore.jsx";

// Marks for the stems the live board has no drawing for.
const EXTRA_ICONS = {
  mix: { fill: "", line: "M4 9.5v5M8 6v12M12 3v18M16 7.5v9M20 10v4" },
  piano: {
    fill: "M3 4h18a1.5 1.5 0 0 1 1.5 1.5v13a1.5 1.5 0 0 1-1.5 1.5H3a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 3 4zM3.2 5.7v12.6h17.6V5.7z",
    line: "M7.8 12v6M12 12v6M16.2 12v6",
    keys: "M6.4 5.7h2.8v6.6H6.4zM10.6 5.7h2.8v6.6h-2.8zM14.8 5.7h2.8v6.6h-2.8z",
  },
};
export default function StemIcon({ id }) {
  const icon = STEM_ICONS[id] || EXTRA_ICONS[id];
  if (!icon) return null;
  return (
    <svg className="stage-stem-icon" viewBox="-1 -1 26 26" aria-hidden="true">
      {icon.fill && <path d={icon.fill} fill="currentColor" fillRule="evenodd" />}
      {icon.keys && <path d={icon.keys} fill="currentColor" />}
      {icon.line && <path d={icon.line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />}
      {icon.thin && <path d={icon.thin} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />}
    </svg>
  );
}
