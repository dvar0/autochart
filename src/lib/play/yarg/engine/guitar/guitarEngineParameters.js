// Ported from YARG.Core Engine/Guitar/GuitarEngineParameters.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { BaseEngineParameters } from "../baseEngineParameters.js";

export class GuitarEngineParameters extends BaseEngineParameters {
    constructor(hitWindow, maxMultiplier, spWhammyBuffer, sustainDropLeniency, starMultiplierThresholds,
        soloBonusStarMultiplierThresholds, hopoLeniency, strumLeniency, strumLeniencySmall, infiniteFrontEnd,
        antiGhosting, soloTaps, noStarPowerOverlap, enableLanes) {
        super(hitWindow, maxMultiplier, spWhammyBuffer, sustainDropLeniency, starMultiplierThresholds,
            soloBonusStarMultiplierThresholds, enableLanes);

        this.hopoLeniency = hopoLeniency;

        this.strumLeniency = strumLeniency;
        this.strumLeniencySmall = strumLeniencySmall;

        this.infiniteFrontEnd = infiniteFrontEnd;
        this.antiGhosting = antiGhosting;

        this.soloTaps = soloTaps;
        this.noStarPowerOverlap = noStarPowerOverlap;
    }
}
