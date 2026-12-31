import { t } from "../../../i18n/index.js";

// Mouse and key reference for the open tab, opened from the ? in the stage head
// so the screen itself stays free of instructions. `canInpaint`: Tab has an
// Inpaint tab to switch to. `part`: guitar or bass, for the note on what the
// final chart takes from the Expert slot's take.
export default function EditHelp({ tab, canInpaint = true, part = "guitar" }) {
  const Kbd = ({ children }) => <kbd className="edit-kbd">{children}</kbd>;
  return (
    <div className="edit-menu edit-help">
      <div className="insp-eyebrow">{t("MOUSE")}</div>
      {tab === "regen" ? (
        <dl className="insp-keys">
          <dt>{t("Click a section or bar")}</dt><dd>{t("Pick it, or unpick it")}</dd>
          <dt>{t("Click or drag the timeline")}</dt><dd>{t("Move the playhead")}</dd>
          <dt>{t("[ ] on the timeline")}</dt><dd>{t("What the roll shows")}</dd>
          <dt><Kbd>Alt</Kbd> + {t("drag the timeline")}</dt><dd>{t("Don't snap to sections")}</dd>
          <dt>{t("Drag across the roll")}</dt><dd>{t("Pick bars")}</dd>
          <dt>{t("Drag over picked bars")}</dt><dd>{t("Unpick them")}</dd>
          <dt>{t("Right-drag")}</dt><dd>{t("Unpick bars")}</dd>
          <dt>{t("Drag a bar-row block")}</dt><dd>{t("Move that area")}</dd>
          <dt>{t("Drag its grips")}</dt><dd>{t("Stretch it")}</dd>
          <dt>{t("Click its arrow")}</dt><dd>{t("Stretch it to the end")}</dd>
          <dt>{t("Wheel")}</dt><dd>{t("Scroll the roll")}</dd>
          <dt><Kbd>Ctrl</Kbd> + {t("wheel")}</dt><dd>{t("Zoom")}</dd>
        </dl>
      ) : (
        <dl className="insp-keys">
          <dt>{t("Click a section")}</dt><dd>{t("Jump to it")}</dd>
          <dt>{t("Click or drag the timeline")}</dt><dd>{t("Move the playhead")}</dd>
          <dt>{t("Drag the ruler")}</dt><dd>{t("Mark bars to loop")}</dd>
          <dt>{t("Right-drag the ruler")}</dt><dd>{t("Unmark bars")}</dd>
          <dt>{t("[ ] on the timeline")}</dt><dd>{t("What the roll shows")}</dd>
          <dt><Kbd>Alt</Kbd> + {t("drag the timeline")}</dt><dd>{t("Don't snap to sections")}</dd>
          <dt>{t("Click empty space")}</dt><dd>{t("Add a note, or clear the selection")}</dd>
          <dt>{t("Click the Open row")}</dt><dd>{t("Add an open note")}</dd>
          <dt>{t("Click a note")}</dt><dd>{t("Pick it, or unpick it")}</dd>
          <dt>{t("Drag")}</dt><dd>{t("Select notes")}</dd>
          <dt><Kbd>Shift</Kbd> + {t("click")}</dt><dd>{t("Add to the selection")}</dd>
          <dt>{t("Drag a note")}</dt><dd>{t("Move it")}</dd>
          <dt>{t("Drag the handle after a note")}</dt><dd>{t("Sustain")}</dd>
          <dt>{t("Right-click")}</dt><dd>{t("Delete")}</dd>
          <dt>{t("Right-click one fret of a chord")}</dt><dd>{t("Take only that fret out")}</dd>
          <dt>{t("Wheel")}</dt><dd>{t("Scroll the roll")}</dd>
          <dt><Kbd>Ctrl</Kbd> + {t("wheel")}</dt><dd>{t("Zoom")}</dd>
        </dl>
      )}
      <div className="insp-eyebrow">{t("HIGHWAY")}</div>
      <dl className="insp-keys">
        {tab !== "regen" && (
          <>
            <dt>{t("Click")}</dt><dd>{t("Add a note, or clear the selection")}</dd>
            <dt>{t("Click beside the highway")}</dt><dd>{t("Add or pick an open note")}</dd>
            <dt><Kbd>Ctrl</Kbd> + {t("click")}</dt><dd>{t("Add or pick an open note")}</dd>
            <dt>{t("Click a note")}</dt><dd>{t("Pick it, or unpick it")}</dd>
            <dt>{t("Drag a note")}</dt><dd>{t("Move it")}</dd>
            <dt>{t("Right-click a note")}</dt><dd>{t("Delete")}</dd>
          </>
        )}
        <dt>{t("Wheel")}</dt><dd>{t("Step through the song")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("KEYS")}</div>
      <dl className="insp-keys">
        {canInpaint && <><dt><Kbd>Tab</Kbd></dt><dd>{t("Inpaint / Edit")}</dd></>}
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("Play / pause")}</dd>
        <dt><Kbd>[</Kbd> <Kbd>]</Kbd></dt><dd>{t("Previous / next section")}</dd>
        <dt><Kbd>L</Kbd></dt><dd>{t("Loop")}</dd>
        <dt><Kbd>M</Kbd></dt><dd>{t("Clap on every note. A slowed song over 15 minutes or 32 MB claps only with a stem picked.")}</dd>
        {tab === "regen" ? (
          <><dt><Kbd>R</Kbd></dt><dd>{t("Inpaint the selection")}</dd></>
        ) : (
          <>
            <dt><Kbd>N</Kbd> <Kbd>H</Kbd> <Kbd>T</Kbd></dt><dd>{t("Strum, HOPO, tap: the picked notes, or new ones")}</dd>
            <dt><Kbd>S</Kbd> <Kbd>Q</Kbd></dt><dd>{t("Star power, snap")}</dd>
            <dt><Kbd>←</Kbd> <Kbd>→</Kbd></dt><dd>{t("Move the selection one grid step")}</dd>
            <dt><Kbd>↑</Kbd> <Kbd>↓</Kbd></dt><dd>{t("Move the selection across the lanes")}</dd>
            <dt><Kbd>Ctrl</Kbd> <Kbd>A</Kbd> <Kbd>C</Kbd> <Kbd>X</Kbd> <Kbd>V</Kbd></dt><dd>{t("Select all, copy, cut, paste")}</dd>
            <dt><Kbd>Ctrl</Kbd> <Kbd>D</Kbd></dt><dd>{t("Duplicate the selection after itself")}</dd>
            <dt>{t("Pasting")}</dt><dd>{t("The copy follows the pointer: click the roll to put it down, Enter puts it at the ghost, Esc or right-click lets go")}</dd>
            <dt><Kbd>{t("Del")}</Kbd></dt><dd>{t("Delete the selection")}</dd>
          </>
        )}
        <dt><Kbd>Ctrl</Kbd> <Kbd>Z</Kbd></dt><dd>{t("Undo")}</dd>
        <dt><Kbd>Esc</Kbd></dt><dd>{t("Clear the selection")}</dd>
      </dl>
      {tab !== "regen" && (
        <p className="edit-help-note">
          {part === "guitar"
            ? t("The final chart takes star power, solos and sections from the Expert slot's take, or the hardest filled one.")
            : t("The final chart takes star power and solos from the Expert slot's take, or the hardest filled one.")}
        </p>
      )}
    </div>
  );
}
