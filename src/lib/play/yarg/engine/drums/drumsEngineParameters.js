// Ported from YARG.Core Engine/Drums/DrumsEngineParameters.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { BaseEngineParameters } from "../baseEngineParameters.js";

// DrumsEngineParameters.DrumMode (nested enum in C#): also available as DrumsEngineParameters.DrumMode
export const DrumMode = Object.freeze({
    NonProFourLane: 0,
    ProFourLane: 1,
    FiveLane: 2,
    Elite: 3,
});

export class DrumsEngineParameters extends BaseEngineParameters {
    static DrumMode = DrumMode;

    constructor(hitWindow, maxMultiplier, starMultiplierThresholds, soloBonusStarMultiplierThresholds, mode,
        noStarPowerOverlap, enableLanes) {
        super(hitWindow, maxMultiplier, 0, 0, starMultiplierThresholds, soloBonusStarMultiplierThresholds, enableLanes);

        this.mode = mode;
        // Ghost notes are below this threshold, Accent notes are above 1 - threshold (float)
        this.velocityThreshold = Math.fround(0.35);
        // The maximum allowed time (seconds) between notes to use context-sensitive velocity scoring (float)
        this.situationalVelocityWindow = Math.fround(1.5);
        // Whether or not we can earn more star power while its already active
        this.noStarPowerOverlap = noStarPowerOverlap;
    }
}
