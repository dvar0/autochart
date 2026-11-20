import { I } from "../../icons.jsx";
import { msg, t } from "../../i18n/index.js";
import { partHasInpaint } from "../../data/generationSettings.js";

function noInpaintReason(part) {
  if (part === "vocals") return t("Vocals can't be inpainted yet");
  if (part === "bass") return t("Bass can't be inpainted yet");
  return t("Drums can't be inpainted yet");
}

const TABS = [
  { id: "generate", label: msg("Generate"), icon: I.boltFill, title: msg("Make new takes") },
  { id: "regen", label: msg("Inpaint"), icon: I.spark, title: msg("Redo bars of the selected take") },
  { id: "edit", label: msg("Edit"), icon: I.pencil, title: msg("Edit the selected take's notes") },
];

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
  const inpaints = partHasInpaint(part, project.partGenerators?.[part]);
  const locked = inpaints ? {} : { regen: noInpaintReason(part) };
  return (
    <div className="work-tabs-bar">
      <div className="work-tabs" role="tablist" aria-label={t("Mode")}>
        {TABS.map(({ id, label, icon: Icon, title }) => {
          const reason = locked[id] || (workTab === "generate" ? blockedReason : "");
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
              title={blocked ? reason : id === "generate" || !inpaints ? t(title) : t("{action} (Tab switches)", { action: t(title) })}
            >
              <Icon /> {t(label)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
