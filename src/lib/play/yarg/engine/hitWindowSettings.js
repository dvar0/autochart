// Ported from YARG.Core Engine/HitWindowSettings.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { clamp } from "../utility/mathUtil.js";

// A class in C# (reference semantics).
export class HitWindowSettings {
    constructor(maxWindow, minWindow, frontToBackRatio, isDynamic, dwSlope, dwScale, dwGamma,
        laneAutohitWindow, laneProximityProtectionWindow) {
        // Swap max and min if necessary to ensure that max is always larger than min
        if (maxWindow < minWindow) {
            [maxWindow, minWindow] = [minWindow, maxWindow];
        }

        this.scale = 1.0;
        this.maxWindow = maxWindow;
        this.minWindow = minWindow;
        this.frontToBackRatio = frontToBackRatio;

        this.isDynamic = isDynamic;
        this.dynamicWindowSlope = clamp(dwSlope, 0, 1);
        this.dynamicWindowScale = clamp(dwScale, 0.3, 3);
        this.dynamicWindowGamma = clamp(dwGamma, 0.1, 10);

        this.laneAutohitWindow = laneAutohitWindow;
        this.laneProximityProtectionWindow = laneProximityProtectionWindow;

        this._minMaxWindowRatio = this.minWindow / this.maxWindow;
    }

    getFrontEnd(fullWindow) {
        return -(Math.abs(fullWindow / 2) * this.frontToBackRatio) * this.scale;
    }

    getBackEnd(fullWindow) {
        return Math.abs(fullWindow / 2) * (2 - this.frontToBackRatio) * this.scale;
    }

    calculateHitWindow(averageTimeDistance) {
        if (!this.isDynamic) {
            return this.maxWindow;
        }

        return this.darkYargImpl(averageTimeDistance);
    }

    originalYargImpl(averageTimeDistance) {
        averageTimeDistance *= 1000;

        const sqrt = Math.sqrt(averageTimeDistance + this._minMaxWindowRatio);
        const tenth = 0.1 * averageTimeDistance;
        let realSize = tenth * sqrt + this.minWindow * 1000;

        realSize /= 1000;

        return clamp(realSize, this.minWindow, this.maxWindow);
    }

    secondYargImpl(averageTimeDistance) {
        averageTimeDistance *= 1000;

        const minOverFive = this.minWindow / 5 * 1000;

        const sqrt = minOverFive * Math.sqrt(averageTimeDistance * this._minMaxWindowRatio);
        const eighthAverage = 0.125 * averageTimeDistance;
        let realSize = eighthAverage + sqrt + this.minWindow * 1000;

        realSize /= 1000;

        return clamp(realSize, this.minWindow, this.maxWindow);
    }

    thirdYargImpl(averageTimeDistance) {
        averageTimeDistance *= 1000;

        const curve = (x) => 0.2 * x + Math.sqrt(17 * x);
        let realSize = curve(Math.sqrt(this.minWindow * 1000 / 40) * averageTimeDistance) + this.minWindow * 1000;

        realSize /= 1000;

        return clamp(realSize, this.minWindow, this.maxWindow);
    }

    // NOTE: uses Math.pow. .NET's Math.Pow (C runtime pow) can differ from V8's in the last bit for
    // some inputs; only reachable with dynamic hit windows (the default preset is not dynamic).
    darkYargImpl(averageTimeDistance) {
        averageTimeDistance *= 1000;

        const curve = (x) => {
            const minWindowMillis = this.minWindow * 1000;
            const maxWindowMillis = this.maxWindow * 1000;

            const maxMultiScale = maxWindowMillis * this.dynamicWindowScale;

            const gammaPow = Math.pow(x / maxMultiScale, this.dynamicWindowGamma);

            const minMultiSlope = minWindowMillis * this.dynamicWindowSlope;
            const result = gammaPow * (maxWindowMillis - minMultiSlope) + minMultiSlope;

            return result;
        };

        let realSize = curve(averageTimeDistance);

        realSize /= 1000;

        return clamp(realSize, this.minWindow, this.maxWindow);
    }
}
