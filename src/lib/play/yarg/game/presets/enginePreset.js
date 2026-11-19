// Ported from YARG.Core Game/Presets/EnginePreset.cs, EnginePreset.Defaults.cs and EnginePreset.Instruments.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only the pieces needed to build the default preset's five-fret guitar and drums engine parameters
// are ported (no vocals / pro keys presets, no Casual/Precision/Solo Taps presets, no settings metadata).

import { HitWindowSettings } from "../../engine/hitWindowSettings.js";
import { GuitarEngineParameters } from "../../engine/guitar/guitarEngineParameters.js";
import { DrumsEngineParameters } from "../../engine/drums/drumsEngineParameters.js";

export const DEFAULT_WHAMMY_BUFFER = 0.25;

export const DEFAULT_SUSTAIN_DROP_LENIENCY = 0.025;

export const DEFAULT_MAX_MULTIPLIER = 4;
export const BASS_MAX_MULTIPLIER = 6;

// A preset for a hit window. This should be used within each engine preset class.
export class HitWindowPreset {
    constructor() {
        this.isDynamic = false;
        this.maxWindow = 0.14;
        this.minWindow = 0.14;

        this.dynamicScale = 1.0;
        this.dynamicSlope = 0.93;
        this.dynamicGamma = 1.5;
        this.frontToBackRatio = 1.0;
        this.laneAutohitWindow = 0.160;
        this.laneProximityProtectionWindow = 0.080;
    }

    create() {
        return new HitWindowSettings(this.maxWindow, this.minWindow, this.frontToBackRatio, this.isDynamic,
            this.dynamicSlope, this.dynamicScale, this.dynamicGamma, this.laneAutohitWindow,
            this.laneProximityProtectionWindow);
    }

    copy() {
        const c = new HitWindowPreset();
        c.isDynamic = this.isDynamic;
        c.maxWindow = this.maxWindow;
        c.minWindow = this.minWindow;
        c.dynamicScale = this.dynamicScale;
        c.dynamicSlope = this.dynamicSlope;
        c.dynamicGamma = this.dynamicGamma;
        c.frontToBackRatio = this.frontToBackRatio;
        c.laneAutohitWindow = this.laneAutohitWindow;
        c.laneProximityProtectionWindow = this.laneProximityProtectionWindow;
        return c;
    }
}

// The engine preset for five fret guitar. Also used for six fret guitar.
export class FiveFretGuitarPreset {
    constructor() {
        this.antiGhosting = true;
        this.infiniteFrontEnd = false;
        this.soloTaps = false;
        this.noStarPowerOverlap = false;
        this.enableLanes = true;

        this.hopoLeniency = 0.08;
        this.strumLeniency = 0.05;
        this.strumLeniencySmall = 0.025;
        this.sustainDropLeniency = DEFAULT_SUSTAIN_DROP_LENIENCY;

        this.hitWindow = new HitWindowPreset();
        this.hitWindow.maxWindow = 0.14;
        this.hitWindow.minWindow = 0.14;
        this.hitWindow.isDynamic = false;
        this.hitWindow.frontToBackRatio = 1.0;
        this.hitWindow.laneAutohitWindow = 0.160;
    }

    copy() {
        const c = new FiveFretGuitarPreset();
        c.antiGhosting = this.antiGhosting;
        c.infiniteFrontEnd = this.infiniteFrontEnd;
        c.hopoLeniency = this.hopoLeniency;
        c.strumLeniency = this.strumLeniency;
        c.strumLeniencySmall = this.strumLeniencySmall;
        c.hitWindow = this.hitWindow.copy();
        c.soloTaps = this.soloTaps;
        c.noStarPowerOverlap = this.noStarPowerOverlap;
        c.enableLanes = this.enableLanes;
        return c;
    }

    // starMultiplierThresholds / soloBonusStarMultiplierThresholds: float values (Math.fround applied here).
    create(starMultiplierThresholds, soloBonusStarMultiplierThresholds, isBass) {
        const hitWindow = this.hitWindow.create();
        return new GuitarEngineParameters(
            hitWindow,
            isBass ? BASS_MAX_MULTIPLIER : DEFAULT_MAX_MULTIPLIER,
            DEFAULT_WHAMMY_BUFFER,
            this.sustainDropLeniency,
            toFloatArray(starMultiplierThresholds),
            toFloatArray(soloBonusStarMultiplierThresholds),
            this.hopoLeniency,
            this.strumLeniency,
            this.strumLeniencySmall,
            this.infiniteFrontEnd,
            this.antiGhosting,
            this.soloTaps,
            this.noStarPowerOverlap,
            this.enableLanes);
    }
}

// The engine preset for four and five lane drums.
export class DrumsPreset {
    constructor() {
        this.noStarPowerOverlap = false;
        this.enableLanes = true;

        this.hitWindow = new HitWindowPreset();
        this.hitWindow.maxWindow = 0.14;
        this.hitWindow.minWindow = 0.14;
        this.hitWindow.isDynamic = false;
        this.hitWindow.frontToBackRatio = 1.0;
        this.hitWindow.laneAutohitWindow = 0.160;
    }

    copy() {
        const c = new DrumsPreset();
        c.noStarPowerOverlap = this.noStarPowerOverlap;
        c.enableLanes = this.enableLanes;
        c.hitWindow = this.hitWindow.copy();
        return c;
    }

    // mode: a DrumsEngineParameters.DrumMode value
    create(starMultiplierThresholds, soloBonusStarMultiplierThresholds, mode) {
        const hitWindow = this.hitWindow.create();
        return new DrumsEngineParameters(
            hitWindow,
            DEFAULT_MAX_MULTIPLIER,
            toFloatArray(starMultiplierThresholds),
            toFloatArray(soloBonusStarMultiplierThresholds),
            mode,
            this.noStarPowerOverlap,
            this.enableLanes);
    }
}

// float[] literals like {0.06f, 0.12f} become Math.fround'ed numbers (idempotent on already-float values).
function toFloatArray(values) {
    return Array.from(values, (v) => Math.fround(v));
}

export class EnginePreset {
    static Default = new EnginePreset("Default", true);

    // `default` is also exposed under the lowerCamelCase spelling of the C# name.
    static get default() {
        return EnginePreset.Default;
    }

    constructor(name, defaultPreset = false) {
        this.name = name;
        this.defaultPreset = defaultPreset;

        this.fiveFretGuitar = new FiveFretGuitarPreset();
        this.sixFretGuitar = new FiveFretGuitarPreset();
        this.drums = new DrumsPreset();
    }
}
