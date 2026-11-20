import { useEffect, useRef, useState } from "react";
import useCoverAccent from "../../hooks/useCoverAccent.js";
import { coverArtSeed } from "../../lib/coverArt/render.js";
import useGenerateProject from "./useGenerateProject.js";
import useParts from "./parts.jsx";
import { PartEditRail, PartEditTimeline } from "./DrumStage.jsx";
import { FINAL_SLOT_ORDER, getVersionDifficulty } from "../../services/finalChart.js";
import ProjectBar from "./ProjectBar.jsx";
import PreviewStage from "./PreviewStage.jsx";
import TakesDeck from "./TakesDeck.jsx";
import Console from "./Console.jsx";
import MoreSettings from "./MoreSettings.jsx";
import { LyricSetSheet } from "./vocals/LyricSets.jsx";
import EditTimeline from "./edit/EditTimeline.jsx";
import EditInspector from "./edit/EditInspector.jsx";
import useEditWorkspace from "./edit/useEditWorkspace.js";
import useVocalEditor from "./vocals/useVocalEditor.js";
import { LyricsSheet, VocalEditRail, VocalEditTimeline } from "./vocals/VocalEdit.jsx";
import useDrumEditor from "./drums/useDrumEditor.js";
import { DrumEditRail, DrumEditTimeline } from "./drums/DrumEdit.jsx";
import LibraryFolderPrompt from "../../components/LibraryFolderPrompt.jsx";

import UnsupportedGenerationState from "./UnsupportedGenerationState.jsx";
import { targetLabel } from "../../data/supportedTargets.js";
import { t } from "../../i18n/index.js";
// Generate screen v3 — "Studio Deck". DAW mental model: monitor (stage) in the
// middle, channel strip (console) on the right, takes at the bottom. This file
// owns only the grid skeleton and hands the project state hook to each region.
//
// The rail's tabs pick the job. Generate shows the console and the takes
// deck; Inpaint and Edit swap them for the editor panel and the song map +
// piano roll. The stage stays put through every switch: one highway, one
// playhead.
export default function GeneratePage({ importedSong, initialFile = null, onOpenSongFolders, onSongTitle, onSaved, onGeneratedSong, onProjectIdentified, onSetup, onOpenSettings, active = true, workspaceKey, onBusyChange, theme = "light" }) {
  const project = useGenerateProject({ importedSong, onSaved, onGeneratedSong, onProjectIdentified, visible: active });
  const highwayRef = useRef(null);
  const parts = useParts(project);
  // The drums editor has its own keys, so guitar's step aside on that part.
  const ws = useEditWorkspace(project, highwayRef, active, parts.part !== "drums", parts.part !== "drums" && parts.part !== "vocals");
  const vocalEditing = active && parts.part === "vocals" && project.workTab === "edit";
  const vocalEd = useVocalEditor(project, parts, highwayRef, vocalEditing);
  const drumEditing = active && parts.part === "drums" && project.workTab !== "generate";
  const drumEd = useDrumEditor(project, parts, highwayRef, drumEditing);

  // The rail wears the song's color, as the Library's panel does. The color
  // settles once typing pauses, so each keystroke doesn't draw a cover.
  const { title, artist } = project.details || {};
  const named = Boolean(project.songId || project.sourceAudioFile) && Boolean(title || artist);
  const seed = named ? coverArtSeed(title, artist) : null;
  const [tintSeed, setTintSeed] = useState(seed);
  useEffect(() => {
    const timer = setTimeout(() => setTintSeed(seed), 400);
    return () => clearTimeout(timer);
  }, [seed]);
  const { tint } = useCoverAccent({ cover: project.albumUrl, artSeed: tintSeed }, theme);

  // A project begun from the web Start page arrives with its song file. (Under
  // StrictMode this runs twice; the second read supersedes the first.)
  useEffect(() => {
    if (initialFile) project.handleMediaFile(initialFile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The web rail names the open song.
  const songTitle = project.hasMedia ? project.details?.title || t("Untitled song") : "";
  useEffect(() => {
    onSongTitle?.(workspaceKey, songTitle);
  }, [workspaceKey, songTitle, onSongTitle]);

  useEffect(() => {
    onBusyChange?.(workspaceKey, project.busy);
  }, [workspaceKey, project.busy, onBusyChange, active]);

  // Keep the project and its job subscription alive while away. Unmount the
  // playback surfaces so hidden projects don't keep playing audio or rendering.
  if (!active) return null;

  if (project.unsupportedTarget) {
    return (
      <UnsupportedGenerationState
        targetLabel={targetLabel(project.targetPlatform, project.targetArch)}
        message={project.setupMessage}
      />
    );
  }

  if (project.setupBlocking) {
    return (
      <div className="ac-body setup-cta-page">
        <main className="settings-main">
          <header className="page-head">
            <h1 className="page-title">{t("Autochart needs its model")}</h1>
            <p className="page-sub">
              {t("It writes your charts, so download it before making one.")}
            </p>
          </header>
          <section className="setup-cta-panel">
            <div>
              <h2>{t("The model isn't installed")}</h2>
              <p>{project.setupMessage || t("Open setup to download it.")}</p>
            </div>
            <button className="btn-primary" onClick={onSetup}>
              {t("Open setup")}
            </button>
          </section>
        </main>
      </div>
    );
  }

  const editing = project.workTab !== "generate";
  // Drums or bass on Inpaint or Edit show a still piano roll of the take
  // picked for the difficulty being edited.
  const other = parts.other;
  const partTake = other?.takes.find((take) => take.id === other.selectedId) || null;
  const partDifficulty = partTake
    ? FINAL_SLOT_ORDER.find((difficulty) => other.slots[difficulty] === partTake.id) || getVersionDifficulty(partTake)
    : parts.editDifficulty;
  return (
    <div className="ac-body">
      <div className="main" style={{ padding: 0 }}>
        <div className={"gen-screen" + (editing ? " is-editing" : "")} data-tab={project.workTab} style={{ "--art-accent": tint }}>
          <ProjectBar project={project} parts={parts} />
          <PreviewStage project={project} parts={parts} ws={ws} highwayRef={highwayRef} onOpenSongFolders={onOpenSongFolders} />
          {editing && parts.part === "vocals" ? (
            <>
              <VocalEditTimeline project={project} ed={vocalEd} highwayRef={highwayRef} active={vocalEditing} />
              <VocalEditRail project={project} ed={vocalEd} />
              {vocalEd.lyricsOpen && <LyricsSheet ed={vocalEd} />}
            </>
          ) : editing && parts.part === "drums" ? (
            <>
              <DrumEditTimeline project={project} ed={drumEd} highwayRef={highwayRef} active={drumEditing} />
              <DrumEditRail project={project} ed={drumEd} />
            </>
          ) : editing && other ? (
            <>
              <PartEditTimeline part={other.id} take={partTake} difficulty={partDifficulty} />
              <PartEditRail part={other.id} project={project} take={partTake} difficulty={partDifficulty} />
            </>
          ) : editing ? (
            <>
              <EditTimeline project={project} ws={ws} />
              <EditInspector project={project} ws={ws} />
            </>
          ) : (
            <>
              {project.hasMedia && <TakesDeck project={project} parts={parts} />}
              <Console project={project} parts={parts} />
              {project.hasMedia && project.advancedSettingsOpen && <MoreSettings project={project} />}
              {project.hasMedia && parts.part === "vocals" && parts.lyrics.editing && (
                <LyricSetSheet key={parts.lyrics.editingId} lyrics={parts.lyrics} />
              )}
            </>
          )}
        </div>
        <LibraryFolderPrompt gate={project.libraryFolderGate} onOpenSettings={onOpenSettings} />
      </div>
    </div>
  );
}
