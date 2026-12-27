import { useEffect, useRef, useState } from "react";
import useCoverAccent from "../../hooks/useCoverAccent.js";
import { coverArtSeed } from "../../lib/coverArt/render.js";
import useGenerateProject, { usePreviewAudio } from "./useGenerateProject.js";
import useParts from "./parts.jsx";
import { PART_BY_ID } from "../../data/modelFamilies.js";
import { DIFF } from "../../data/difficultyMetadata.js";
import { pickPartTake } from "./partTakes.js";
import { otherPhraseSource } from "../../../shared/partTracks.js";
import ProjectBar, { useSettledSeed } from "./ProjectBar.jsx";
import PreviewStage from "./PreviewStage.jsx";
import TakesDeck from "./TakesDeck.jsx";
import Console from "./Console.jsx";
import MoreSettings from "./MoreSettings.jsx";
import { LyricSetSheet } from "./vocals/LyricSets.jsx";
import { LyricsFindSheet } from "./vocals/LyricsFind.jsx";
import LyricsTakeRail from "./vocals/LyricsTake.jsx";
import EditTimeline from "./edit/EditTimeline.jsx";
import EditInspector from "./edit/EditInspector.jsx";
import useEditWorkspace from "./edit/useEditWorkspace.js";
import useRollPartEditor from "./edit/useRollPartEditor.js";
import useVocalEditor from "./vocals/useVocalEditor.js";
import { LyricsSheet, VocalEditRail, VocalEditTimeline } from "./vocals/VocalEdit.jsx";
import useDrumEditor from "./drums/useDrumEditor.js";
import { DrumEditRail, DrumEditTimeline } from "./drums/DrumEdit.jsx";
import LibraryFolderPrompt from "../../components/LibraryFolderPrompt.jsx";
import { loadVideoExportSheet, loadedVideoExportSheet } from "../../components/videoExportSheetLoader.js";
import RbMissingSheet from "../../components/RbMissingSheet.jsx";

import UnsupportedGenerationState from "./UnsupportedGenerationState.jsx";
import { targetLabel } from "../../data/supportedTargets.js";
import { t } from "../../i18n/index.js";
import { isEditTab } from "./WorkTabs.jsx";

// The video sheet, once its code is in (see videoExportSheetLoader).
function VideoSheet({ project, parts }) {
  const { closeVideoSheet, setStatusMsg } = project;
  const [Sheet, setSheet] = useState(loadedVideoExportSheet);
  useEffect(() => {
    if (Sheet) return undefined;
    let live = true;
    loadVideoExportSheet().then(
      (loaded) => { if (live) setSheet(() => loaded); },
      () => {
        if (!live) return;
        closeVideoSheet();
        setStatusMsg(t("Couldn't open the video export. Reload Autochart and try again."));
      }
    );
    return () => { live = false; };
  }, [Sheet, closeVideoSheet, setStatusMsg]);
  return Sheet ? <Sheet project={project} parts={parts} onClose={closeVideoSheet} /> : null;
}

// Generate screen v3 — "Studio Deck". DAW mental model: monitor (stage) in the
// middle, channel strip (console) on the right, takes at the bottom. This file
// owns only the grid skeleton and hands the project state hook to each region.
//
// The rail's tabs pick the job. Generate shows the console and the takes
// deck; Inpaint and Edit swap them for the editor panel and the song map +
// piano roll. The stage stays put through every switch: one highway, one
// playhead.
export default function GeneratePage({ importedSong, initialFile = null, onOpenSongFolders, onSongTitle, onSaved, onGeneratedSong, onProjectIdentified, onSetup, onOpenSettings, active = true, workspaceKey, onBusyChange, theme = "light", videoRequest = null, onVideoRequestHandled = null }) {
  const baseProject = useGenerateProject({ importedSong, onSaved, onGeneratedSong, onProjectIdentified, visible: active });
  const highwayRef = useRef(null);
  const parts = useParts(baseProject);
  const activePartTake = parts.isGuitar
    ? null
    : parts.other?.takes.find((take) => take.id === parts.other.selectedId) || null;
  const previewAudio = usePreviewAudio(baseProject, { part: parts.part, partTake: activePartTake });
  const project = { ...baseProject, ...previewAudio };
  // The drums editor has its own keys, so guitar's step aside on that part.
  const { editor, guitarKeys, stageEdit } = PART_BY_ID[parts.part];

  // Library's Export > Video opens the project and then the video sheet.
  useEffect(() => {
    if (!videoRequest) return;
    project.openVideoSheet?.();
    onVideoRequestHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRequest]);
  // Bass is edited by the guitar editor, over its own take: its session
  // stands in for the guitar's under the same tabs. Its take's own audio and
  // lead-in stay on stage while it is open.
  const rollEditing = active && editor === "roll" && isEditTab(project.workTab);
  const rollEd = useRollPartEditor("bass", parts.bass, project, parts.editDifficulty, rollEditing);
  const editProject = editor === "roll"
    ? { ...project, ...rollEd, track: rollEd.editor.previewTrack }
    : project;
  const ws = useEditWorkspace(editProject, highwayRef, { visible: active, keys: guitarKeys, stage: stageEdit, songSections: parts.songSections });
  const vocalEditing = active && editor === "vocals" && project.workTab === "edit";
  const vocalEd = useVocalEditor(project, parts, highwayRef, vocalEditing);
  const drumEditing = active && editor === "drums" && isEditTab(project.workTab);
  const drumEd = useDrumEditor(project, parts, highwayRef, drumEditing);
  // The stage's Inpaint wiring (compare, progress, playhead) reads the open
  // editor's workspace: guitar's and bass's useEditWorkspace, drums' its own
  // editor, which exposes the same comparing / compareCharts / onProgress /
  // setPlaying / toggleCompare.
  const regenWs = parts.part === "drums" ? drumEd : ws;

  // The rail wears the song's color, as the Library's panel does. The color
  // settles once typing pauses, so each keystroke doesn't draw a cover.
  const { title, artist } = project.details || {};
  const named = Boolean(project.songId || project.sourceAudioFile) && Boolean(title || artist);
  const seed = named ? coverArtSeed(title, artist) : null;
  const tintSeed = useSettledSeed(seed, true);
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

  // The project stays mounted while a run is on, while a lyrics alignment
  // is still going, and while parts are still queued for it: the queue lives
  // in the page and carries on in the background.
  useEffect(() => {
    onBusyChange?.(workspaceKey, project.busy || project.partsQueued || Boolean(project.lyricsAlignRun && !project.lyricsAlignRun.settled));
  }, [workspaceKey, project.busy, project.partsQueued, project.lyricsAlignRun, onBusyChange, active]);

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

  const editing = isEditTab(project.workTab);
  // A take outside the slot that gives the final chart its star power and
  // solos has its strips dimmed and labelled: the difficulty whose take they
  // come from.
  const openTakeId = parts.part === "guitar"
    ? project.editor.draftVersion?.id || project.editor.sourceVersion?.id || ""
    : parts.part === "drums" ? drumEd.take?.id || "" : parts.part === "bass" ? pickPartTake(parts.bass, parts.editDifficulty).take?.id || "" : "";
  const phrasesFrom = parts.part === "vocals" ? "" : otherPhraseSource(parts.slotsByPart[parts.part], openTakeId);
  const rollPick = pickPartTake(parts.bass, parts.editDifficulty);
  const bassMissing = editor === "roll" && !rollPick.take && (
    <p className="drum-edit-empty">
      <b>{t("No {difficulty} bass take yet", { difficulty: DIFF[rollPick.difficulty]?.name || rollPick.difficulty })}</b>
      <span>{t("Make one on the Generate tab, or pick another difficulty.")}</span>
    </p>
  );
  return (
    <div className="ac-body">
      <div className="main" style={{ padding: 0 }}>
        <div className={"gen-screen" + (editing ? " is-editing" : "")} data-tab={project.workTab} style={{ "--art-accent": tint }}>
          <ProjectBar project={project} parts={parts} />
          <PreviewStage project={project} parts={parts} ws={regenWs} highwayRef={highwayRef} onOpenSongFolders={onOpenSongFolders} />
          {editing && editor === "vocals" ? (
            <>
              <VocalEditTimeline project={project} ed={vocalEd} highwayRef={highwayRef} active={vocalEditing} />
              <VocalEditRail project={project} ed={vocalEd} />
              {vocalEd.lyricsOpen && <LyricsSheet ed={vocalEd} highwayRef={highwayRef} />}
            </>
          ) : editing && editor === "drums" ? (
            <>
              <DrumEditTimeline project={project} ed={drumEd} highwayRef={highwayRef} active={drumEditing} phrasesFrom={phrasesFrom} />
              <DrumEditRail project={project} ed={drumEd} />
            </>
          ) : editing ? (
            <>
              <EditTimeline project={editProject} ws={ws} empty={bassMissing} phrasesFrom={phrasesFrom} part={parts.part} />
              <EditInspector project={editProject} ws={ws} part={parts.part} />
            </>
          ) : (
            <>
              {project.hasMedia && <TakesDeck project={project} parts={parts} highwayRef={highwayRef} />}
              {project.workTab === "lyrics" && editor === "vocals"
                ? <LyricsTakeRail project={project} parts={parts} />
                : <Console project={project} parts={parts} />}
              {project.hasMedia && project.advancedSettingsOpen && <MoreSettings project={project} />}
              {project.hasMedia && editor === "vocals" && parts.lyrics.editing && (
                <LyricSetSheet key={parts.lyrics.editingId} lyrics={parts.lyrics} highwayRef={highwayRef} />
              )}
              {project.hasMedia && editor === "vocals" && parts.lyrics.finding && (
                <LyricsFindSheet lyrics={parts.lyrics} project={project} />
              )}
            </>
          )}
        </div>
        <LibraryFolderPrompt gate={project.libraryFolderGate} onOpenSettings={onOpenSettings} />
      </div>
      {project.videoSheetOpen && (
        <VideoSheet project={project} parts={parts} />
      )}
      {project.rbMissingSheet && <RbMissingSheet {...project.rbMissingSheet} onClose={project.closeRbMissingSheet} />}
    </div>
  );
}
