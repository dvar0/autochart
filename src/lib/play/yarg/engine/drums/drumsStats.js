// Ported from YARG.Core Engine/Drums/DrumsStats.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Serialization / replay constructors are not ported.

import { BaseStats } from "../baseStats.js";

export class DrumsStats extends BaseStats {
    constructor() {
        super();

        // Number of overhits which have occurred.
        this.overhits = 0;

        // Number of overhits which have occurred for each drum action.
        // C# Dictionary<int, int>: a Map (insertion ordered, keys are DrumsAction numbers).
        this.overhitsByAction = new Map();

        // Number of ghosts the player hit with correct dynamics.
        this.ghostsHit = 0;

        // Total number of ghost notes in the chart.
        this.totalGhosts = 0;

        // Number of accents the player hit with correct dynamics.
        this.accentsHit = 0;

        // Total number of accent notes in the chart.
        this.totalAccents = 0;

        // Amount of points earned from hitting notes with correct dynamics.
        this.dynamicsBonus = 0;
    }

    reset() {
        super.reset();
        this.overhits = 0;
        this.overhitsByAction.clear();
        this.ghostsHit = 0;
        // Don't reset TotalGhosts

        this.accentsHit = 0;
        // Don't reset TotalAccents

        this.dynamicsBonus = 0;
    }

    // action: int? (null when there is none)
    recordOverhit(action) {
        this.overhits = (this.overhits + 1) | 0;

        if (action === null || action === undefined) {
            return;
        }

        this.overhitsByAction.set(action, ((this.overhitsByAction.get(action) ?? 0) + 1) | 0);
    }
}
