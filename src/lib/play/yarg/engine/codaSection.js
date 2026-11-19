// Ported from YARG.Core Engine/CodaSection.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

const MAX_DRUM_SCORE = 750;
const MAX_FRET_SCORE = 150;

/**
 * A Coda Section (aka Big Rock Ending)
 *
 * During a coda section, the player can press frets or strike pads at will
 * and can collect whatever bonus is currently available for the corresponding
 * lane. If the player successfully plays the notes at the end of the coda
 * section, the collected bonus score will be awarded to the player.
 */
export class CodaSection {
    // Time taken for bonus to recharge after collection
    static BONUS_RECHARGE_TIME = 1.5;

    static getNormalizedTimeSinceLastHit(visualTime, mostRecentTime) {
        const v = Math.min(visualTime - mostRecentTime, CodaSection.BONUS_RECHARGE_TIME) / CodaSection.BONUS_RECHARGE_TIME;
        return Math.fround(Math.min(Math.max(v, 0), 1));
    }

    constructor(scoringZones, startTime, endTime) {
        // This is not the number of visible lanes on the track, this is the
        // number of notional lanes used for calculating the bonus score based
        // on fret presses or drum hits.
        this.scoringZones = scoringZones;
        // Last time bonus was collected for given lane
        this.lastCollectedTime = new Array(scoringZones).fill(0);
        this._fretMode = scoringZones > 1;
        // Maximum bonus for one fret press or drum hit
        this.maxLaneScore = this._fretMode ? MAX_FRET_SCORE : MAX_DRUM_SCORE;
        // The total bonus that will be awarded if the BRE is successful
        this.totalCodaBonus = 0;
        this.startTime = startTime;
        this.endTime = endTime;
        // MissNote will change this if necessary
        this.success = true;

        this._actionToScoringZone = null; // Map<int, int> | null
        this.onLaneHit = null;
    }

    // Five fret instruments should pass something that can be interpreted as
    // a lane index.
    hitLane(time, action) {
        let scoringZoneIndex = action;

        if (action < 0) {
            // How?
            return;
        }

        if (this._actionToScoringZone != null && this._actionToScoringZone.has(action)) {
            scoringZoneIndex = this._actionToScoringZone.get(action);
        }

        // Remap values that don't correspond to a lane
        if (scoringZoneIndex >= this.scoringZones) {
            scoringZoneIndex = (scoringZoneIndex % this.scoringZones) | 0;
        }

        // Collect bonus for this lane
        if (this._fretMode) {
            const bonusScore = this.getCurrentScoringZonePayout(scoringZoneIndex, time);
            this.lastCollectedTime[scoringZoneIndex] = time;
            this.totalCodaBonus = (this.totalCodaBonus + bonusScore) | 0;
        } else {
            // Non-fret instruments only have one scoring lane
            const bonusScore = this.getCurrentScoringZonePayout(0, time);
            this.lastCollectedTime[0] = time;
            this.totalCodaBonus = (this.totalCodaBonus + bonusScore) | 0;
        }

        this.onLaneHit?.(action);
    }

    missNote() {
        this.success = false;
    }

    overhit() {
        this.success = false;
    }

    // Resets Coda state. Useful for replay rewind or practice mode restart.
    reset(earnedBonus = 0) {
        this.success = true;
        this.totalCodaBonus = earnedBonus;

        for (let i = 0; i < this.lastCollectedTime.length; i++) {
            this.lastCollectedTime[i] = 0;
        }
    }

    getCurrentScoringZonePayout(scoringZoneIndex, time) {
        return Math.floor((Math.min(time - this.lastCollectedTime[scoringZoneIndex], CodaSection.BONUS_RECHARGE_TIME) / CodaSection.BONUS_RECHARGE_TIME) * this.maxLaneScore) | 0;
    }

    getTimeSinceLastHit(fret, time) {
        return time - this.lastCollectedTime[fret];
    }

    setLaneIndexes(indexToLane) {
        this._actionToScoringZone = indexToLane;
    }
}
