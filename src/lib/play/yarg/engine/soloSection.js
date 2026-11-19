// Ported from YARG.Core Engine/SoloSection.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

export class SoloSection {
    constructor(start, end, noteCount) {
        this.noteCount = noteCount;
        this.notesHit = 0;
        this.soloBonus = 0;
        this.startTick = start;
        this.endTick = end;
    }

    updateNoteCount(noteCount) {
        this.noteCount = noteCount;
    }
}
