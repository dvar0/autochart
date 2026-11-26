import { I } from "../../icons.jsx";
import { msg, t } from "../../i18n/index.js";
import { PART_BY_ID } from "../../data/modelFamilies.js";

const GENERATE_TAB = { id: "generate", label: msg("Generate"), icon: I.boltFill, title: msg("Make new takes") };
const EDIT_TAB = { id: "edit", label: msg("Edit"), icon: I.pencil, title: msg("Edit the selected take's notes") };
const TABS = [
  GENERATE_TAB,
  { id: "regen", label: msg("Inpaint"), icon: I.spark, title: msg("Redo bars of the selected take") },
  EDIT_TAB,
];
// Vocals have no Inpaint: their middle tab makes a take from timed lyrics.
const VOCAL_TABS = [
  GENERATE_TAB,
  { id: "lyrics", label: msg("Lyrics"), icon: I.list, title: msg("Make a take from lyrics with times") },
  EDIT_TAB,
];

// Whether a tab opens a take in an editor (Inpaint, Edit). Generate and
// Lyrics make takes and keep the takes deck.
export function isEditTab(tab) {
  return tab === "regen" || tab === "edit";
}

// The three jobs, at the top of the right rail. Inpaint and Edit open the
// selected take; the stage keeps playing through a switch. The bar stays
// pinned while the rail scrolls under it. `part` is the part being worked on:
// other parts don't need a guitar take to edit, and Inpaint is off on a part
// whose model can't redo bars.
export default function WorkTabs({ project, part = "guitar" }) {
  const { workTab, openWorkTab, editBlockedReason, hasMedia, busyAction } = project;
  const partBlocked = !hasMedia
    ? t("Generate a take first")
    : busyAction === "generating" || busyAction === "separating" ? t("Wait for the generation to finish") : "";
  const blockedReason = part === "guitar" ? editBlockedReason : partBlocked;
  const inpaints = project.partInpaints(part);
  const noInpaint = PART_BY_ID[part].noInpaint;
  const locked = inpaints || !noInpaint ? {} : { regen: t(noInpaint) };
  const tabs = part === "vocals" ? VOCAL_TABS : TABS;
  return (
    <div className="work-tabs-bar">
      <div className="work-tabs" role="tablist" aria-label={t("Mode")}>
        {tabs.map(({ id, label, icon: Icon, title }) => {
          const reason = locked[id] || (id === "lyrics" ? (hasMedia ? "" : t("Choose a media file first.")) : !isEditTab(workTab) ? blockedReason : "");
          const blocked = id !== "generate" && Boolean(reason);
          return (
            <button
              key={id}
              role="tab"
              aria-selected={workTab === id}
              className={workTab === id ? "active" : ""}
              data-tab={id}
              onClick={() => void openWorkTab(id, { part })}
              disabled={blocked}
              title={blocked ? reason : !isEditTab(id) || !inpaints ? t(title) : t("{action} (Tab switches)", { action: t(title) })}
            >
              <Icon /> {t(label)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
