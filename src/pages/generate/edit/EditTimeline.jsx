import { I } from "../../../icons.jsx";
import EditOverview from "./EditOverview.jsx";
import PianoRollEditor from "./PianoRollEditor.jsx";
import { MIN_COMPARE_CHARTS } from "../useGenerateProject.js";
import { ClapControl, EditToolbar } from "./editFrame.jsx";
import { usePlayhead } from "./useEditWorkspace.js";
import { t } from "../../../i18n/index.js";

// The bottom of the Inpaint and Edit tabs, where Generate has its takes
// deck: transport and song map, then the full-width piano roll.
// `empty`: what to show in place of the roll when another part has no take.
// `phrasesFrom`: the difficulty whose take gives the final chart its star
// power and solos, when it isn't the one open here ("" otherwise). `part`:
// guitar or bass.
export default function EditTimeline({ project, ws, empty = null, phrasesFrom = "", part = "guitar" }) {
  const { editor, undoEditorChange, redoEditorChange } = project;
  const playhead = usePlayhead(ws.playhead);
  const doc = ws.doc;
  if (!doc) return empty ? <section className="edit-timeline" data-keeps-sheets><div className="edit-roll">{empty}</div></section> : null;
  const regen = ws.tab === "regen";
  const playheadTick = doc.tempoMap.secondsToTick(playhead.time);

  return (
    <section className="edit-timeline" data-keeps-sheets>
      <EditToolbar
        playing={ws.playing}
        onPlay={ws.togglePlay}
        loop={{
          on: Boolean(ws.loopOn && ws.loops.length),
          onClick: ws.toggleLoop,
          disabled: !ws.canLoop,
          title: regen
            ? (ws.canLoop ? t("Loop the area the playhead is in (L)") : t("Select something to loop"))
            : ws.loopMarks.length ? t("Loop the marked bars (L)") : t("Loop the area the playhead is in (L)"),
          label: t("Loop"),
        }}
        afterLoop={<ClapControl clap={ws.clap} />}
        time={playhead.time}
        duration={playhead.duration || doc.durationSec}
        map={(
          <EditOverview
            doc={doc}
            bars={ws.bars}
            sections={ws.sections}
            regions={regen ? ws.dragPreview?.regions || ws.regions : []}
            lifted={ws.dragPreview?.active || null}
            origin={ws.dragPreview?.origin || null}
            pending={ws.pending}
            loops={ws.loops}
            activeLoop={ws.activeLoop}
            view={ws.view}
            playheadTick={playheadTick}
            endTick={ws.songEndTick}
            onScrub={ws.scrub}
            onSection={ws.pickSection}
          />
        )}
        grid={{ value: ws.snap, onChange: ws.setSnap, resolution: ws.doc?.resolution || 192, title: t("New and moved notes snap to this grid"), disabled: regen }}
        zoom={{
          out: () => ws.rollApiRef.current?.zoom(0.8),
          in: () => ws.rollApiRef.current?.zoom(1.25),
          outTitle: t("Zoom out (−)"),
          inTitle: t("Zoom in (+)"),
        }}
        history={{ undo: undoEditorChange, redo: redoEditorChange, canUndo: editor.canUndo, canRedo: editor.canRedo }}
      >
        {/* Same button, same corner as the takes deck's. A part with no
            Inpaint has no tries to compare. */}
        {ws.canInpaint && (
          <button
            className={"deck-compare-btn" + (ws.comparing ? " active" : "")}
            onClick={ws.toggleCompare}
            disabled={!ws.comparing && ws.compareMarks.length < MIN_COMPARE_CHARTS}
            title={
              ws.comparing
                ? t("Back to single preview")
                : ws.compareMarks.length < MIN_COMPARE_CHARTS
                  ? t("Check at least two takes to compare")
                  : undefined
            }
          >
            {ws.comparing ? <><I.close /> {t("Comparing")}</> : t("Compare ({count})", { count: ws.compareMarks.length })}
          </button>
        )}
      </EditToolbar>

      <div className="edit-roll">
        <PianoRollEditor
          project={project}
          mode={ws.tab}
          bars={ws.bars}
          sections={ws.sections}
          regions={regen ? ws.regions : []}
          onPickSection={ws.pickSection}
          onBoxSelect={ws.boxSelect}
          onClearSelection={ws.clearSelection}
          onSetSelection={ws.setRegions}
          onPreviewSelection={ws.setDragPreview}
          songEndTick={ws.songEndTick}
          pending={ws.pending}
          loops={ws.loops}
          activeLoop={ws.activeLoop}
          loopMarks={ws.loopMarks}
          onSetLoopMarks={ws.setLoopMarks}
          apiRef={ws.rollApiRef}
          onViewChange={ws.setView}
          playheadStore={ws.playhead}
          snap={ws.snap}
          playing={ws.playing}
          onSeek={ws.seekTime}
          phrasesFrom={phrasesFrom}
          noteKinds={ws.noteKindMap}
          newType={ws.newType}
          newNoteKind={ws.newNoteKind}
          paste={ws.paste && ws.tab === "edit" ? { ...ws.paste, commit: ws.commitPaste, cancel: ws.cancelPaste } : null}
        />
      </div>
    </section>
  );
}
