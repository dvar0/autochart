// Ported from YARG.Core Engine/Guitar/Engines/YargFiveFretGuitarEngine.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { GuitarEngine } from "../guitarEngine.js";
import { EngineTimer } from "../../engineTimer.js";
import { CodaSection } from "../../codaSection.js";
import { BaseEngine } from "../../baseEngine.js";
import { GuitarAction } from "../../../input/inputActions.js";
import { FiveFretGuitarFret } from "../../../chart/notes/guitarNote.js";
import { PhraseType } from "../../../chart/events/phrase.js";

export class YargFiveFretGuitarEngine extends GuitarEngine {
    // Special value used to trigger BRE animations for open notes, since most BRE animation is
    // driven by GuitarActions, which don't include an explicit "open strum" value
    static OPEN_BRE_INPUT = 2147483647; // int.MaxValue

    get wildcardMask() {
        return 1 << (FiveFretGuitarFret.Wildcard - 1);
    }

    constructor(chart, syncTrack, engineParameters, isBot) {
        super(chart, syncTrack, engineParameters, isBot);
    }

    updateBot(time) {
        if (!this.isBot || this.noteIndex >= this.notes.length) {
            return;
        }

        this.isStarPowerInputActive = this.canStarPowerActivate && !this.isStarPowerInputActive;

        const note = this.notes[this.noteIndex];

        if (time < note.time) {
            return;
        }

        this.lastButtonMask = this.effectiveButtonMask;
        this.effectiveButtonMask = note.noteMask & 0xff;

        if (this.isCodaActive) {
            this.handleCodaFretChange(time);
        }

        this.hasTapped = this.effectiveButtonMask !== this.lastButtonMask;
        this.isFretPress = true;
        this.hasStrummed = false;
        this.strumLeniencyTimer.start(time);

        for (const sustain of this.activeSustains) {
            const sustainNote = sustain.note;

            if (!sustainNote.isExtendedSustain) {
                continue;
            }

            if (sustainNote.isDisjoint) {
                this.effectiveButtonMask = (this.effectiveButtonMask | (sustainNote.disjointMask & 0xff)) & 0xff;
            } else {
                this.effectiveButtonMask = (this.effectiveButtonMask | (sustainNote.noteMask & 0xff)) & 0xff;
            }
        }
    }

    mutateStateWithInput(gameInput) {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;
        const action = gameInput.action;

        let newNoteInput = false;

        // Star power
        if (action === GuitarAction.StarPower) {
            this.isStarPowerInputActive = gameInput.button;
        } else if (action === GuitarAction.Whammy) {
            this.startWhammyTimer(gameInput.time);
        } else if ((action === GuitarAction.StrumDown || action === GuitarAction.StrumUp) && gameInput.button) {
            this.hasStrummed = true;
            newNoteInput = true;
        } else if (this.isFretInput(gameInput)) {
            this.lastButtonMask = this.effectiveButtonMask;
            this.hasFretted = true;
            this.isFretPress = gameInput.button;

            this.toggleFret(gameInput.action, gameInput.button);

            // No other frets are held, enable the "open fret"
            if ((this.effectiveButtonMask & ~OPEN_MASK) === 0) {
                this.effectiveButtonMask = (this.effectiveButtonMask | OPEN_MASK) & 0xff;
            } else {
                // Some frets are held, disable the "open fret"
                this.effectiveButtonMask = (this.effectiveButtonMask & (~OPEN_MASK & 0xff)) & 0xff;
            }

            newNoteInput = true;
        }

        if (newNoteInput && this.isLaneActive) {
            const laneMask = this.getLaneMask();
            if (this.maskIsMultiFret(this.requiredLaneNote)) {
                // Submit entire button mask to active chord lane
                this.submitLaneNote(laneMask);
            } else {
                // Submit right-most fret to active single lane
                const singleFretMask = laneMask === OPEN_MASK ? OPEN_MASK : 1 << (this.getMostSignificantBit(laneMask) - 1);
                this.submitLaneNote(singleFretMask);
            }
        }
    }

    updateHitLogic(time) {
        this.updateTimers();

        let strumEatenByHopo = false;

        // This is up here so overstrumming still works when there are no notes left
        if (this.hasStrummed) {
            // Hopo was hit recently, eat strum input
            if (this.hopoLeniencyTimer.isActive) {
                this.strumLeniencyTimer.disable(time, true);

                // Disable hopo leniency as hopos can only eat one strum
                this.hopoLeniencyTimer.disable(time, true);

                strumEatenByHopo = true;
                this.reRunHitLogic = true;
            } else {
                // Strummed while strum leniency is active (double strum)
                if (this.strumLeniencyTimer.isActive) {
                    this.overstrum();
                }
            }

            if (!strumEatenByHopo) {
                let offset = 0;

                if (this.noteIndex >= this.notes.length || !this.isNoteInWindow(this.notes[this.noteIndex])) {
                    offset = this.engineParameters.strumLeniencySmall;
                }

                BaseEngine.startTimer(this.strumLeniencyTimer, this.currentTime, offset);

                this.reRunHitLogic = true;
            }
        }

        // Update bot (will return if not enabled)
        this.updateBot(time);

        if (this.isCodaActive) {
            this.handleCodaFretChange(time);
        }

        // Quit early if there are no notes left
        if (this.noteIndex >= this.notes.length) {
            this.hasStrummed = false;
            this.hasFretted = false;
            this.isFretPress = false;
            this.updateSustains();
            return;
        }

        const note = this.notes[this.noteIndex];

        const hitWindow = this.engineParameters.hitWindow.calculateHitWindow(this.getAverageNoteDistance(note));
        const frontEnd = this.engineParameters.hitWindow.getFrontEnd(hitWindow);

        if (this.hasFretted) {
            this.hasTapped = true;

            // This is the time the front end will expire. Used for hit logic with infinite front end
            this.frontEndExpireTime = this.currentTime + Math.abs(frontEnd);

            // Check for fret ghosting
            // We want to run ghost logic regardless of the setting for the ghost counter
            const ghosted = this.checkForGhostInput(note);

            // This variable controls hit logic for ghosting
            this.wasNoteGhosted = this.engineParameters.antiGhosting && (ghosted || this.wasNoteGhosted);

            // Add ghost inputs to stats regardless of the setting for anti ghosting
            if (ghosted && !this.isCodaActive) {
                this.engineStats.ghostInputs = (this.engineStats.ghostInputs + 1) | 0;
            }
        }

        this.checkForNoteHit();
        this.updateSustains();

        this.hasStrummed = false;
        this.hasFretted = false;
        this.isFretPress = false;
    }

    checkForNoteHit() {
        for (let i = this.noteIndex; i < this.notes.length; i++) {
            const isFirstNoteInWindow = i === this.noteIndex;
            const note = this.notes[i];

            if (note.wasFullyHitOrMissed()) {
                break;
            }

            const out = { missed: false };
            if (!this.isNoteInWindowOut(note, out)) {
                if (isFirstNoteInWindow && out.missed) {
                    // Intercept missed note while lane phrase is active
                    if (this.autohitNoteFromLane(note)) {
                        break;
                    }

                    this.missNote(note);
                }

                break;
            }

            // Cannot hit the note
            if (!this.canNoteBeHit(note)) {
                // Note skipping not allowed on the first note if hopo/tap
                if ((note.isHopo || note.isTap) && this.noteIndex === 0) {
                    break;
                }

                // Continue to the next note (skipping the current one)
                continue;
            }

            // Defines whether solo tapping is allowed
            // Only if SoloTaps engine parameter is set, solo is active, and no non-solo buttons are pressed
            // Also allow tap if the note is a solo start note, since IsSoloActive isn't set until after this point
            const soloTapAllowed = this.engineParameters.soloTaps && (this.isSoloActive || note.isSoloStart) && !this.standardButtonHeld;

            // Handles hitting a hopo notes
            // If first note is a hopo then it can be hit without combo (for practice mode)
            const hopoCondition = note.isHopo && isFirstNoteInWindow
                && (this.engineStats.combo > 0 || this.noteIndex === 0);

            // If a note is a tap then it can be hit only if it is the closest note, unless
            // the combo is 0 then it can be hit regardless of the distance (note skipping)
            const tapCondition = (note.isTap || soloTapAllowed) && (isFirstNoteInWindow || this.engineStats.combo === 0);

            const frontEndIsExpired = note.time > this.frontEndExpireTime;
            const canUseInfFrontEnd =
                this.engineParameters.infiniteFrontEnd || !frontEndIsExpired || this.noteIndex === 0;

            // Attempt to hit with hopo/tap rules
            if (this.hasTapped && (hopoCondition || tapCondition) && canUseInfFrontEnd && !this.wasNoteGhosted) {
                this.hitNote(note);
                break;
            }

            // If hopo/tap checks failed then the note can be hit if it was strummed
            if ((this.hasStrummed || this.strumLeniencyTimer.isActive)
                && (isFirstNoteInWindow || (this.noteIndex > 0 && this.engineStats.combo === 0))) {
                this.hitNote(note);

                break;
            }
        }
    }

    canNoteBeHit(note) {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        let buttonsMasked = this.effectiveButtonMask; // ushort
        if (this.activeSustains.count > 0) {
            for (const sustain of this.activeSustains) {
                const sustainNote = sustain.note;

                if (sustainNote.isExtendedSustain) {
                    // Remove the note mask if its an extended sustain
                    // Difference between NoteMask and DisjointMask is that DisjointMask is only a single fret
                    // while NoteMask is the entire chord

                    // TODO Notes cannot be hit if a sustain of the same fret is being held e.g H-ELL Solo 3C5

                    const maskToRemove = sustainNote.isDisjoint ? sustainNote.disjointMask : sustainNote.noteMask;
                    buttonsMasked = (buttonsMasked & (~maskToRemove & 0xff)) & 0xffff; // unchecked((byte) ~maskToRemove)
                }
            }

            // If the resulting masked buttons are 0, we need to apply the Open Mask so open notes can be hit
            // Need to make a copy of the button mask to prevent modifying the original
            let buttonMaskCopy = this.effectiveButtonMask;
            if (buttonsMasked === 0) {
                buttonsMasked = (buttonsMasked | OPEN_MASK) & 0xffff;
                buttonMaskCopy = (buttonMaskCopy | OPEN_MASK) & 0xffff;
            }

            // We dont want to use masked buttons for hit logic if the buttons are identical
            if (buttonsMasked !== buttonMaskCopy && this.isNoteHittable(note, buttonsMasked)) {
                return true;
            }
        }

        // If masked/extended sustain logic didn't work, try original ButtonMask
        return this.isNoteHittable(note, this.effectiveButtonMask);
    }

    // Local function IsNoteHittable(GuitarNote note, ushort buttonsMasked) of CanNoteBeHit
    isNoteHittable(note, buttonsMasked) {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        // Wildcard notes are always hittable regardless of what frets are held
        if (note.fret === FiveFretGuitarFret.Wildcard) {
            return true;
        }

        // Only used for sustain logic
        const useDisjointSustainMask = note.isDisjoint && note.wasHit;

        // Use the DisjointMask for comparison if disjointed and was hit (for sustain logic)
        const noteMask = useDisjointSustainMask ? note.disjointMask : note.noteMask;

        // If disjointed and is sustain logic (was hit), can hit if disjoint mask matches
        if (useDisjointSustainMask && (note.disjointMask & buttonsMasked) !== 0) {
            if ((note.disjointMask & buttonsMasked) !== 0) {
                return true;
            }

            if ((note.noteMask & OPEN_MASK) !== 0) {
                return true;
            }
        }

        // Open chords
        // Contains open fret but the note mask is not strictly the open mask
        if ((noteMask & OPEN_MASK) !== 0 && noteMask !== OPEN_MASK) {
            // Open chords are basically normal chords except no anchoring in any circumstances
            // Prevents HOPO/Tap chords from being anchored

            const buttonsMaskedWithOpen = buttonsMasked | OPEN_MASK;

            if (buttonsMaskedWithOpen === noteMask) {
                return true;
            }
        }

        // If holding exact note mask, can hit
        if (buttonsMasked === noteMask) {
            return true;
        }

        // Anchoring

        // XORing the two masks will give the anchor (held frets) around the note.
        const anchorButtons = buttonsMasked ^ noteMask;

        // Chord logic
        if (note.isChord) {
            if (note.isStrum) {
                // Buttons must match note mask exactly for strum chords
                return buttonsMasked === noteMask;
            }

            // Anchoring hopo/tap chords

            // Get the lowest fret of the chord.
            const chordMask = this.getChordLowestFretMask(note);

            // Anchor part:
            // Lowest fret of chord must be bigger or equal to anchor buttons
            // (can't hold note higher than the highest fret of chord)

            // Button mask subtract the anchor must equal chord mask (all frets of chord held)
            return this.isAnchoringValid(anchorButtons, chordMask) && ((buttonsMasked - anchorButtons) | 0) === note.noteMask;
        }

        // Anchoring single notes
        // Anchors are buttons held lower than the note mask

        // Remove the open mask from note otherwise this will always pass (as its higher than all notes)
        // This is only used for single notes, open chords are handled above
        return this.isAnchoringValid(anchorButtons, noteMask & (~OPEN_MASK & 0xff));
    }

    hitNote(note) {
        // Defines whether solo tapping is allowed
        // Only if SoloTaps engine parameter is set, solo is active, and no non-solo buttons are pressed
        const soloTapAllowed = this.engineParameters.soloTaps && (this.isSoloActive || note.isSoloStart) && !this.standardButtonHeld;

        if (note.isHopo || note.isTap || soloTapAllowed) {
            this.hasTapped = false;
            BaseEngine.startTimer(this.hopoLeniencyTimer, this.currentTime);
        } else {
            // This line allows for hopos/taps to be hit using infinite front end after strumming
            this.hasTapped = true;

            // Does the same thing but ensures it still works when infinite front end is disabled
            this.frontEndExpireTime = EngineTimer.resetStatic();
        }

        this.strumLeniencyTimer.disable(this.currentTime, true);

        for (let i = 0; i < this.activeSustains.count; i++) {
            const sustainNote = this.activeSustains.get(i).note;

            const sustainMask = sustainNote.isDisjoint ? sustainNote.disjointMask : sustainNote.noteMask;
            if ((sustainMask & note.noteMask) !== 0) {
                this.endSustain(i, true, this.currentTick >= sustainNote.tickEnd);
            }
        }

        super.hitNote(note);
    }

    missNote(note) {
        this.hasTapped = false;
        super.missNote(note);
    }

    updateTimers() {
        if (this.hopoLeniencyTimer.isActive && this.hopoLeniencyTimer.isExpired(this.currentTime)) {
            this.hopoLeniencyTimer.disable(this.currentTime);

            this.reRunHitLogic = true;
        }

        if (this.strumLeniencyTimer.isActive) {
            if (this.strumLeniencyTimer.isExpired(this.currentTime)) {
                this.overstrum();
                this.strumLeniencyTimer.disable(this.currentTime);

                this.reRunHitLogic = true;
            }
        }
    }

    checkForGhostInput(note) {
        // First note cannot be ghosted, nor can a note be ghosted if a button is unpressed (pulloff)
        if (note.previousNote == null || !this.isFretPress) {
            return false;
        }

        // Note can only be ghosted if it's in timing window
        if (!this.isNoteInWindow(note)) {
            return false;
        }

        const highestHeldFret = this.getMostSignificantBit(this.effectiveButtonMask);

        // Input is a hammer-on if the highest fret held is higher than the highest fret of the previous mask
        const isHammerOn = highestHeldFret > this.getMostSignificantBit(this.lastButtonMask);

        // Input is a hammer-on and the button pressed is neither part of the note mask (incorrect fret) nor forgiven by
        // a nearby trill lane
        if (isHammerOn && (this.effectiveButtonMask & note.noteMask) === 0 && !this.isGhostInTrillLeniencyWindow(highestHeldFret - 1)) {
            return true;
        }

        return false;
    }

    // Checks if anchor buttons are valid for the given target fret value.
    // Anchor frets must be strictly lower than the target fret.
    // For 5-fret, fret number equals bit position, so direct comparison works.
    isAnchoringValid(anchorButtons, targetFretValue) {
        if (anchorButtons === 0) {
            return true;
        }

        // For 5-fret, bit position == fret number, MSB gives highest anchor fret.
        // Compare bit positions on both sides: targetFretValue is a mask, so compare
        // against its MSB index rather than the raw mask value.
        return this.getMostSignificantBit(anchorButtons) < this.getMostSignificantBit(targetFretValue);
    }

    handleCodaFretChange(time) {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        // We shouldn't be called if a coda isn't active, but let's check just in case
        if (!this.isCodaActive) {
            return;
        }

        const coda = this.codas[this.currentCodaIndex];

        // This creates a button mask for each fret, indexed by fret number
        const fretMask = this.createCodaFretMask();
        let changed = 0;
        let pressed = 0;

        for (let i = 0; i < fretMask.length; i++) {
            fretMask[i] = (1 << i) & 0xff;
        }

        // If there was a strum, hit held frets
        if (this.hasStrummed && !this.isBot) {
            pressed = this.effectiveButtonMask;
        } else if (this.isBot || !this.standardButtonHeld) {
            // If there was a fret press this update, we have to tell the CodaSection about it
            if (this.isFretPress) {
                // Figure out which button was pressed
                changed = (this.effectiveButtonMask ^ this.lastButtonMask) & 0xff;
                pressed = (changed & this.effectiveButtonMask) & 0xff;
            }
        }

        if (pressed === OPEN_MASK) {
            coda.hitLane(time, YargFiveFretGuitarEngine.OPEN_BRE_INPUT);
        } else {
            // Hit the corresponding coda lanes
            for (let i = 0; i < fretMask.length; i++) {
                if ((fretMask[i] & pressed) > 0) {
                    coda.hitLane(time, i);
                }
            }
        }
    }

    getCodaSections() {
        const codaSections = [];

        for (const phrase of this.chart.phrases) {
            if (phrase.type !== PhraseType.BigRockEnding) {
                continue;
            }

            codaSections.push(new CodaSection(this.getCodaFretCount(), phrase.time, phrase.timeEnd));
        }

        return codaSections;
    }

    getChordLowestFretMask(note) {
        let chordMask = 0;
        for (let fret = GuitarAction.GreenFret; fret <= GuitarAction.OrangeFret; fret++) {
            chordMask = 1 << fret;

            // If the current fret mask is part of the chord, break
            if ((chordMask & note.noteMask) === chordMask) {
                break;
            }
        }

        return chordMask;
    }

    createCodaFretMask() {
        return new Array(5).fill(0);
    }

    getCodaFretCount() {
        return 5;
    }

    isGhostInTrillLeniencyWindow(inputNote) {
        if (this.isLaneActive) {
            return false;
        }

        if (
            this.noteIndex < this.notes.length // There is a next note
            && this.notes[this.noteIndex].isLaneStart // That note is a lane start
            && this.notes[this.noteIndex].isTrill // That lane is a trill
            && this.notes[this.noteIndex].time - this.currentTime < this.engineParameters.hitWindow.laneProximityProtectionWindow // That trill is starting soon
            && this.laneIncludesInputNote(inputNote, this.notes[this.noteIndex]) // That trill includes the fretted note
        ) {
            return true;
        }

        return (
            this.noteIndex > 0 // There is a previous note
            && this.notes[this.noteIndex - 1].isLaneEnd // That note was a lane end
            && this.notes[this.noteIndex - 1].isTrill // That lane was a trill
            && this.currentTime - this.notes[this.noteIndex - 1].time < this.engineParameters.hitWindow.laneProximityProtectionWindow // That trill ended recently
            && this.laneIncludesInputNote(inputNote, this.notes[this.noteIndex - 1]) // That trill included the fretted note
        );
    }
}
