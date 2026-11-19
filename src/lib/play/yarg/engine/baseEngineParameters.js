// Ported from YARG.Core Engine/BaseEngineParameters.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Serialization / stream constructors are not ported.

export class BaseEngineParameters {
    // starMultiplierThresholds / soloBonusStarMultiplierThresholds: arrays of float values (already
    // Math.fround'ed by the caller).
    constructor(hitWindow, maxMultiplier, spWhammyBuffer, sustainDropLeniency, starMultiplierThresholds,
        soloBonusStarMultiplierThresholds, enableLanes) {
        this.songSpeed = 0;

        this.hitWindow = hitWindow;
        this.starPowerWhammyBuffer = spWhammyBuffer;
        this.sustainDropLeniency = sustainDropLeniency;
        this.maxMultiplier = maxMultiplier;
        this.starMultiplierThresholds = starMultiplierThresholds;
        this.soloBonusStarMultiplierThresholds = soloBonusStarMultiplierThresholds;
        this.enableLanes = enableLanes;
    }
}
