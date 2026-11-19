// Ported from YARG.Core Engine/Guitar/GuitarStats.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { BaseStats } from "../baseStats.js";

export class GuitarStats extends BaseStats {
    constructor() {
        super();
        this.overstrums = 0;
        this.hoposStrummed = 0;
        this.ghostInputs = 0;
    }

    reset() {
        super.reset();
        this.overstrums = 0;
        this.hoposStrummed = 0;
        this.ghostInputs = 0;
    }
}
