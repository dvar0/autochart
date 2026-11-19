// Ported from YARG.Core's Moonscraper chart parser IO/NoteFlagPriority.cs (BSD-3-Clause, Alexander Ong).

import { MoonNote } from "../events/moonNote.js";

const F = MoonNote.Flags;
const hasFlag = (flags, flag) => (flags & flag) === flag;

const NoteBlockingFlagsLookup = new Map([
    [F.Forced, F.Tap],
    [F.ProDrums_Ghost, F.ProDrums_Accent],
]);

const NoteFlagsToRemoveLookup = new Map();
for (const [k, v] of NoteBlockingFlagsLookup) NoteFlagsToRemoveLookup.set(v, k);

export class NoteFlagPriority {
    constructor(flag) {
        this.flagToAdd = flag;
        this.blockingFlag = F.None;
        this.flagToRemove = F.None;
        if (NoteBlockingFlagsLookup.has(flag)) this.blockingFlag = NoteBlockingFlagsLookup.get(flag);
        if (NoteFlagsToRemoveLookup.has(flag)) this.flagToRemove = NoteFlagsToRemoveLookup.get(flag);
    }

    tryApplyToNote(note) {
        if (this.blockingFlag !== F.None && hasFlag(note.flags, this.blockingFlag)) return false;

        note.flags |= this.flagToAdd;
        if (this.flagToRemove !== F.None && hasFlag(note.flags, this.flagToRemove)) {
            note.flags &= ~this.flagToRemove;
        }
        return true;
    }

    areFlagsValid(flags) {
        if (this.flagToAdd === F.None) return true;

        if (this.blockingFlag !== F.None) {
            if (hasFlag(flags, this.blockingFlag) && hasFlag(flags, this.flagToAdd)) return false;
        }
        if (this.flagToRemove !== F.None) {
            if (hasFlag(flags, this.flagToAdd) && hasFlag(flags, this.flagToRemove)) return false;
        }
        return true;
    }

    static Forced = new NoteFlagPriority(F.Forced);
    static Tap = new NoteFlagPriority(F.Tap);
    static InstrumentPlus = new NoteFlagPriority(F.InstrumentPlus);
    static Cymbal = new NoteFlagPriority(F.ProDrums_Cymbal);
    static Accent = new NoteFlagPriority(F.ProDrums_Accent);
    static Ghost = new NoteFlagPriority(F.ProDrums_Ghost);

    static get priorities() {
        return [NoteFlagPriority.Forced, NoteFlagPriority.Tap, NoteFlagPriority.InstrumentPlus,
            NoteFlagPriority.Cymbal, NoteFlagPriority.Accent, NoteFlagPriority.Ghost];
    }

    // AreFlagsValidForAll: returns null when all are valid, else the first invalid priority.
    static areFlagsValidForAll(flags) {
        for (const priority of NoteFlagPriority.priorities) {
            if (!priority.areFlagsValid(flags)) return priority;
        }
        return null;
    }
}
