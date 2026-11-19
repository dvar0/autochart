// Ported from YARG.Core Chart/Notes/DrumNote.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Overloads: the FourLaneDrumPad/FiveLaneDrumPad/int constructors collapse into one (pads are numbers).
// DrumNote.ActivateFlag/ClearFlag(DrumNoteFlags) are activateDrumFlag/clearDrumFlag, because
// the base Note already has activateFlag/clearFlag(NoteFlags).

import { Note } from "./note.js";

export const FourLaneDrumPad = Object.freeze({
    Kick: 0,
    RedDrum: 1,
    YellowDrum: 2,
    BlueDrum: 3,
    GreenDrum: 4,
    YellowCymbal: 5,
    BlueCymbal: 6,
    GreenCymbal: 7,
    Wildcard: 9,
});

export const FiveLaneDrumPad = Object.freeze({
    Kick: 0,
    Red: 1,
    Yellow: 2,
    Blue: 3,
    Orange: 4,
    Green: 5,
    Wildcard: 9,
});

export const DrumNoteType = Object.freeze({
    Neutral: 0,
    Ghost: 1,
    Accent: 2,
});

export const DrumNoteFlags = Object.freeze({
    None: 0,
    StarPowerActivator: 1 << 0,
    KickLane: 1 << 1,
    KickLaneStart: 1 << 2,
    KickLaneEnd: 1 << 3,
});

export const DrumStem = Object.freeze({
    Kick: 0,
    Snare: 1,
    Toms: 2,
    Else: 3,
});

export class DrumNote extends Note {
    constructor(pad, noteType, drumFlags, flags, time, tick, isDoubleKick = false, drumStem = DrumStem.Else) {
        super(flags, time, 0, tick, 0);
        this.pad = pad;
        this.type = noteType;
        this.isDoubleKick = isDoubleKick;
        this.stem = drumStem;
        this.drumFlags = this._drumFlags = drumFlags;
        this._padMask = 1 << pad;
        this.hitVelocity = null; // float?
    }

    // DrumNote(DrumNote other)
    static fromNote(other) {
        const n = new DrumNote(other.pad, other.type, other._drumFlags, other._flags,
            other.time, other.tick, other.isDoubleKick, other.stem);
        n.timeLength = other.timeLength;
        n.tickLength = other.tickLength;
        return n;
    }

    get isKickLane() { return (this.drumFlags & DrumNoteFlags.KickLane) !== 0; }
    get isKickLaneStart() { return (this.drumFlags & DrumNoteFlags.KickLaneStart) !== 0; }
    get isKickLaneEnd() { return (this.drumFlags & DrumNoteFlags.KickLaneEnd) !== 0; }
    get isAnyLane() { return this.isLane || this.isKickLane; }
    get isNeutral() { return this.type === DrumNoteType.Neutral; }
    get isAccent() { return this.type === DrumNoteType.Accent; }
    get isGhost() { return this.type === DrumNoteType.Ghost; }
    get isStarPowerActivator() { return (this.drumFlags & DrumNoteFlags.StarPowerActivator) !== 0; }
    get laneNote() { return this.pad; }

    addChildNote(note) {
        if ((this._padMask & (1 << note.pad)) !== 0) return;
        this._padMask |= 1 << note.pad;
        super.addChildNote(note);
    }

    resetNoteState() {
        super.resetNoteState();
        this.drumFlags = this._drumFlags;
        this.hitVelocity = null;
    }

    activateDrumFlag(drumNoteFlag) {
        this._drumFlags |= drumNoteFlag;
        this.drumFlags |= drumNoteFlag;
    }

    clearDrumFlag(drumNoteFlag) {
        this._drumFlags &= ~drumNoteFlag;
        this.drumFlags &= ~drumNoteFlag;
    }

    copyFlags(other) {
        this._drumFlags = other._drumFlags;
        this.drumFlags = other.drumFlags;
        this.type = other.type;
    }

    cloneNote() {
        return DrumNote.fromNote(this);
    }
}
