// Ported from YARG.Core Engine/BaseStats.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Serialization / replay constructors are not ported.

const fround = Math.fround;

export class BaseStats {
    constructor() {
        // Finalized score (e.g from notes hit and sustains)
        this.committedScore = 0;
        // Score that is currently pending addition (e.g. from active sustains).
        this.pendingScore = 0;
        // Total score earned from hitting notes.
        this.noteScore = 0;
        // Total score earned from holding sustains.
        this.sustainScore = 0;
        // Total score earned from score multipliers.
        this.multiplierScore = 0;
        // Total score earned from band bonuses.
        this.bandBonusScore = 0;
        // The player's current combo
        this.combo = 0;
        // The player's highest combo achieved.
        this.maxCombo = 0;
        // The player's current score multiplier (e.g 2x, 3x)
        this.scoreMultiplier = 0;
        // The score multiplier currently applied to the entire band.
        this.bandMultiplier = 0;
        // Number of notes which have been hit.
        this.notesHit = 0;
        // Number of laned notes which have been hit.
        this.lanedNotesHit = 0;
        // Number of notes in the chart. This value should never be modified.
        this.totalNotes = 0;
        // Number of chords in the chart.
        this.totalChords = 0;
        // Current amount of Star Power ticks the player has. (uint)
        this.starPowerTickAmount = 0;
        // Total ticks of Star Power earned. (uint)
        this.totalStarPowerTicks = 0;
        // Total bars of Star Power filled.
        this.totalStarPowerBarsFilled = 0;
        // Number of times the player has activated Star Power.
        this.starPowerActivationCount = 0;
        // Total amount of time the player has been in Star Power.
        this.timeInStarPower = 0;
        // Amount of Star Power/Overdrive gained from whammy. (uint)
        this.starPowerWhammyTicks = 0;
        // True if the player currently has Star Power active.
        this.isStarPowerActive = false;
        // Number of Star Power phrases which have been hit.
        this.starPowerPhrasesHit = 0;
        // Number of Star Power phrases in the chart. This value should never be modified.
        this.totalStarPowerPhrases = 0;
        // Number of times Star Power was used to revive a bandmate.
        this.starPowerRevives = 0;
        // Amount of points earned from solo bonuses.
        this.soloBonuses = 0;
        // Total number of bonus points available from solos. Should not be modified.
        this.maxSoloBonusPoints = 0;
        // Amount of points earned from coda bonuses.
        this.codaBonuses = 0;
        // Amount of points earned from Star Power.
        this.starPowerScore = 0;
        // The number of stars the player has achieved, along with the progress to the next star. (float)
        this.stars = 0;

        // The total offset. This, together with notes hit is used to calculate the average offset.
        this.totalOffset = 0;
        // The average offset.
        this.averageOffset = 0;
        // Individual note offsets for all hittable note objects, in seconds.
        this.offsetSamples = [];

        // The player's average multiplier. Calculated by CommittedScore / BaseNoteScore (float)
        this.averageMultiplier = 0;
    }

    // Total score across all score values.
    get totalScore() {
        return (((this.committedScore + this.pendingScore) | 0) + this.soloBonuses + this.codaBonuses) | 0;
    }

    // How much the band combo should increment per note or phrase hit for this instrument.
    get bandComboUnits() {
        return 1;
    }

    // The player's current combo, when counted as part of the Band Streak.
    get comboInBandUnits() {
        return Math.imul(this.combo, this.bandComboUnits);
    }

    get bandBonusMultiplier() {
        return this.isStarPowerActive ? (this.bandMultiplier - 2) | 0 : (this.bandMultiplier - 1) | 0;
    }

    get notesMissed() {
        return (this.totalNotes - this.notesHit) | 0;
    }

    get percent() {
        return this.totalNotes === 0 ? 1 : fround(fround(this.notesHit) / fround(this.totalNotes));
    }

    get starPowerPhrasesMissed() {
        return (this.totalStarPowerPhrases - this.starPowerPhrasesHit) | 0;
    }

    get isFullCombo() {
        return this.maxCombo === this.totalNotes;
    }

    reset() {
        this.committedScore = 0;
        this.pendingScore = 0;
        this.noteScore = 0;
        this.sustainScore = 0;
        this.multiplierScore = 0;
        this.bandBonusScore = 0;
        this.combo = 0;
        this.maxCombo = 0;
        this.scoreMultiplier = 1;
        this.bandMultiplier = 1;
        this.notesHit = 0;
        this.totalOffset = 0.0;
        this.averageOffset = 0.0;
        this.offsetSamples.length = 0;
        this.averageMultiplier = 0;
        // Don't reset TotalNotes
        // TotalNotes = 0;

        this.starPowerTickAmount = 0;
        this.totalStarPowerTicks = 0;
        this.totalStarPowerBarsFilled = 0;
        this.starPowerActivationCount = 0;
        this.timeInStarPower = 0;
        this.starPowerWhammyTicks = 0;
        this.isStarPowerActive = false;

        this.starPowerPhrasesHit = 0;
        // TotalStarPowerPhrases = 0;
        this.starPowerRevives = 0;

        this.soloBonuses = 0;
        this.codaBonuses = 0;
        // TotalSoloBonusPoints = 0;
        this.starPowerScore = 0;

        this.stars = 0;
        // NOTE: LanedNotesHit is deliberately not reset by the C# Reset().
    }

    getAverageOffset() {
        const offsetNotes = (this.notesHit - this.lanedNotesHit) | 0;
        return offsetNotes > 0 ? this.totalOffset / offsetNotes : 0.0;
    }

    getOffsetSamples() {
        return this.offsetSamples;
    }

    incrementNotesHit(note, currentTime) {
        this.notesHit = (this.notesHit + 1) | 0;

        if (!note.isAnyLane) {
            const offset = currentTime - note.time;
            this.totalOffset += offset;
            this.offsetSamples.push(offset);
        } else {
            this.lanedNotesHit = (this.lanedNotesHit + 1) | 0;
        }
    }
}
