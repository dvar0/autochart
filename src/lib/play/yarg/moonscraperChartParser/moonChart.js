// Ported from YARG.Core's Moonscraper chart parser MoonChart.cs (BSD-3-Clause, Alexander Ong).
// Overloads: Add(MoonNote/MoonPhrase/MoonText) are told apart by classID here (add), the
// Insert overloads likewise (insert). Add(MoonAnimation) and Remove(...) are not ported (animations
// do not exist in .chart files). InstrumentToChartGameMode lives in moonSong.js.

import { MoonObject } from "./events/moonObject.js";
import { addToEnd, insert } from "./songObjectHelper.js";

export class MoonChart {
    static GameMode = Object.freeze({
        Guitar: 0,
        Drums: 1,
        GHLGuitar: 2,
        ProGuitar: 3,
        ProKeys: 4,
        Vocals: 5,
        EliteDrums: 6,
    });

    constructor(gameMode) {
        this.gameMode = gameMode;
        this.notes = [];
        this.specialPhrases = [];
        this.events = [];
        this.animations = [];
    }

    get isEmpty() {
        return this.notes.length === 0 && this.specialPhrases.length === 0 && this.events.length === 0;
    }

    clear() {
        this.notes.length = 0;
        this.events.length = 0;
        this.specialPhrases.length = 0;
    }

    _listFor(obj) {
        switch (obj.classID) {
            case MoonObject.ID.Note: return this.notes;
            case MoonObject.ID.Phrase: return this.specialPhrases;
            case MoonObject.ID.Text: return this.events;
            default: throw new Error("Unsupported object for MoonChart");
        }
    }

    add(obj) {
        addToEnd(obj, this._listFor(obj));
    }

    insert(obj) {
        return insert(obj, this._listFor(obj));
    }
}
