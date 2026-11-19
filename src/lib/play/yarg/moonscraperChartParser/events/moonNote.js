// Ported from YARG.Core's Moonscraper chart parser Events/MoonNote.cs (BSD-3-Clause, Alexander Ong).
// Only the parts the .chart path uses are ported: the pro-guitar/pro-keys/vocals/elite accessors and
// MakeProGuitarRawNote are left out. `chord` returns an array (the C# one is a lazy enumerable).

import { MoonObject } from "./moonObject.js";

export class MoonNote extends MoonObject {
    static GuitarFret = Object.freeze({ Open: 0, Green: 1, Red: 2, Yellow: 3, Blue: 4, Orange: 5 });
    static DrumPad = Object.freeze({ Kick: 0, Red: 1, Yellow: 2, Blue: 3, Orange: 4, Green: 5 });
    static GHLiveGuitarFret = Object.freeze({
        Open: 0, Black1: 1, Black2: 2, Black3: 3, White1: 4, White2: 5, White3: 6,
    });
    static MoonNoteType = Object.freeze({ Natural: 0, Strum: 1, Hopo: 2, Tap: 3, Cymbal: 4 });
    static Flags = Object.freeze({
        None: 0,
        Forced: 1 << 0,
        Forced_Strum: 1 << 1,
        Forced_Hopo: 1 << 2,
        Tap: 1 << 3,
        ProDrums_Cymbal: 1 << 4,
        ProDrums_Accent: 1 << 5,
        ProDrums_Ghost: 1 << 6,
        InstrumentPlus: 1 << 7,
        DoubleKick: 1 << 7,
        ProGuitar_Muted: 1 << 8,
        Vocals_Percussion: 1 << 9,
        Vocals_Censorship: 1 << 24,
        EliteDrums_Flam: 1 << 10,
        EliteDrums_ForcedIndifferent: 1 << 11,
        EliteDrums_ForcedClosed: 1 << 12,
        EliteDrums_Splash: 1 << 13,
        EliteDrums_InvisibleTerminator: 1 << 14,
        EliteDrums_StrictHatState: 1 << 15,
        EliteDrums_ChannelFlagRed: 1 << 16,
        EliteDrums_ChannelFlagYellow: 1 << 17,
        EliteDrums_ChannelFlagBlue: 1 << 18,
        EliteDrums_ChannelFlagGreen: 1 << 19,
        EliteDrums_Sizzle: 1 << 20,
        EliteDrums_RimBell: 1 << 21,
        EliteDrums_Choke: 1 << 22,
        CodaEnd: 1 << 23,
    });

    constructor(position, rawNote, sustain = 0, flags = MoonNote.Flags.None) {
        super(MoonObject.ID.Note, position);
        this.length = sustain >>> 0;
        this.flags = flags;
        this.rawNote = rawNote;
        this.previous = null;
        this.next = null;
    }

    // Aliases of rawNote in the C# (guitarFret / drumPad / ghliveGuitarFret)
    get guitarFret() { return this.rawNote; }
    get drumPad() { return this.rawNote; }
    get ghliveGuitarFret() { return this.rawNote; }

    get chord() {
        let note = this;
        while (note.previous != null && note.previous.tick === note.tick) note = note.previous;
        const result = [note];
        while (note.next != null && note.tick === note.next.tick) {
            note = note.next;
            result.push(note);
        }
        return result;
    }

    get forced() {
        return (this.flags & MoonNote.Flags.Forced) === MoonNote.Flags.Forced;
    }

    set forced(value) {
        if (value) this.flags |= MoonNote.Flags.Forced;
        else this.flags &= ~MoonNote.Flags.Forced;
    }

    get nextSeperateMoonNote() {
        let n = this.next;
        while (n != null && n.tick === this.tick) n = n.next;
        return n;
    }

    get previousSeperateMoonNote() {
        let p = this.previous;
        while (p != null && p.tick === this.tick) p = p.previous;
        return p;
    }

    valueEquals(obj) {
        const baseEq = super.valueEquals(obj);
        if (!baseEq || !(obj instanceof MoonNote)) return baseEq;
        return this.rawNote === obj.rawNote && this.length === obj.length && this.flags === obj.flags;
    }

    insertionCompareTo(obj) {
        const baseComp = super.insertionCompareTo(obj);
        if (baseComp !== 0 || !(obj instanceof MoonNote)) return baseComp;
        return this.rawNote < obj.rawNote ? -1 : this.rawNote > obj.rawNote ? 1 : 0;
    }

    get isChord() {
        return (this.previous != null && this.previous.tick === this.tick) ||
            (this.next != null && this.next.tick === this.tick);
    }

    isNaturalHopo(hopoThreshold) {
        return !this.isChord &&
            this.previous != null &&
            (this.previous.isChord || this.rawNote !== this.previous.rawNote) &&
            ((this.tick - this.previous.tick) >>> 0) <= hopoThreshold;
    }

    isHopo(hopoThreshold) {
        return this.isNaturalHopo(hopoThreshold) !== this.forced;
    }

    get mask() {
        let mask = 1 << this.rawNote;
        let note = this;
        while (note.previous != null && note.previous.tick === this.tick) {
            note = note.previous;
            mask |= (1 << note.rawNote);
        }
        note = this;
        while (note.next != null && note.tick === note.next.tick) {
            note = note.next;
            mask |= (1 << note.rawNote);
        }
        return mask;
    }

    getMaskWithRequiredFlags(flags) {
        let mask = 0;
        for (const note of this.chord) {
            if (note.flags === flags) mask |= 1 << note.rawNote;
        }
        return mask;
    }

    getGuitarNoteType(hopoThreshold) {
        if ((this.flags & MoonNote.Flags.Tap) !== 0) return MoonNote.MoonNoteType.Tap;
        return this.isHopo(hopoThreshold) ? MoonNote.MoonNoteType.Hopo : MoonNote.MoonNoteType.Strum;
    }

    getDrumsNoteType() {
        const pad = this.rawNote;
        if ((pad === MoonNote.DrumPad.Yellow || pad === MoonNote.DrumPad.Blue || pad === MoonNote.DrumPad.Orange) &&
            (this.flags & MoonNote.Flags.ProDrums_Cymbal) !== 0) {
            return MoonNote.MoonNoteType.Cymbal;
        }
        return MoonNote.MoonNoteType.Strum;
    }

    // IsOpenNote(MoonChart.GameMode); the game mode constants live on MoonChart.GameMode
    isOpenNote(gameMode) {
        switch (gameMode) {
            case 0: return this.rawNote === MoonNote.GuitarFret.Open; // Guitar
            case 2: return this.rawNote === MoonNote.GHLiveGuitarFret.Open; // GHLGuitar
            case 3: return (this.rawNote & 0x1F) === 0; // ProGuitar (fret mask)
            case 1: return this.rawNote === MoonNote.DrumPad.Kick; // Drums
            default: return false;
        }
    }

    cloneImpl() {
        return new MoonNote(this.tick, this.rawNote, this.length, this.flags);
    }
}
