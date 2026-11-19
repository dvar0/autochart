// Ported from YARG.Core Engine/BaseEngine.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { MathUtil, DOUBLE_MIN_VALUE } from "../utility/mathUtil.js";

// Struct in C# (readonly). Immutable here too.
export class EngineFrameUpdate {
    constructor(time, reason) {
        this.time = time;
        this.reason = reason;
    }
}

export class BaseEngine {
    static POINTS_PER_NOTE = 50;
    static POINTS_PER_PRO_NOTE = 50 + 10;
    static POINTS_PER_BEAT = 25;

    // Max number of measures that SP will last when draining
    // SP draining is done based on measures
    static STAR_POWER_MAX_MEASURES = 8;

    // Beat fraction to use for the sustain burst threshold
    static SUSTAIN_BURST_FRACTION = 4;

    // Delegates (events) are nullable function fields with the C# names, lowerCamelCased:
    //   onStarPowerStatus(active), onStarPowerReady(), onSoloStart(soloSection), onSoloEnd(soloSection),
    //   onCodaStart(codaSection), onCodaEnd(codaSection), onComboReset(), onComboIncrement(amount),
    //   onUnisonBonusAwarded(), onPlayerRevived()
    //
    // IMPORTANT: C# runs every class's field initializers (most-derived first) before any constructor
    // body, so `Reset()` called from a base constructor already sees the derived classes' initialized
    // fields. JS runs derived field initializers only after `super()` returns, so engine classes must
    // NOT use class-field syntax: every class puts its initializers in `_initFields()` (calling
    // `super._initFields()` first) and the root constructor calls `this._initFields()` before anything else.
    constructor(syncTrack, isChordSeparate, isBot) {
        this._initFields();

        this.syncTrack = syncTrack;

        this.ticksPerQuarterSpBar = (this.syncTrack.measureResolution * 2) >>> 0;
        this.ticksPerHalfSpBar = (this.ticksPerQuarterSpBar * 2) >>> 0;
        this.ticksPerFullSpBar = (this.ticksPerQuarterSpBar * 4) >>> 0;

        this.treatChordAsSeparate = isChordSeparate;
        this.isBot = isBot;
    }

    _initFields() {
        this.onStarPowerStatus = null;
        this.onStarPowerReady = null;
        this.onSoloStart = null;
        this.onSoloEnd = null;
        this.onCodaStart = null;
        this.onCodaEnd = null;
        this.onComboReset = null;
        this.onComboIncrement = null;
        this.onUnisonBonusAwarded = null;
        this.onPlayerRevived = null;

        this.baseScore = 0;
        this.baseNoteScore = 0;

        this.starPowerIsAllowed = true;

        this.syncTrack = null;

        this.ticksPerQuarterSpBar = 0;
        this.ticksPerHalfSpBar = 0;
        this.ticksPerFullSpBar = 0;

        this.solos = [];
        this.waitCountdowns = [];
        this.codas = [];

        this.inputQueue = [];

        this._scheduledUpdates = [];

        this.noteIndex = 0;

        this.currentTime = 0;
        this.lastUpdateTime = 0;

        this.lastQueuedInputTime = 0;

        this.currentTick = 0;
        this.lastTick = 0;
        this.firstWhammyTick = 0;

        this.currentSoloIndex = 0;
        this.currentStarIndex = 0;
        this.currentWaitCountdownIndex = 0;
        this.currentCodaIndex = 0;

        this.isSoloActive = false;
        // Whether engine should be using coda behavior for overhit/miss/hit
        this.isCodaActive = false;
        // Whether we are in a coda section, regardless of whether coda behavior is active
        this.codaHasStarted = false;

        this.isWaitCountdownActive = false;
        this.isStarPowerInputActive = false;

        // EngineTimer struct; assigned by the generic engine's constructor (default(EngineTimer) until then)
        this.starPowerWhammyTimer = null;

        // A Star Power Sustain was active in the last update.
        this.wasSpSustainActive = false;

        // The current Star Power position, in measure ticks.
        this.starPowerTickPosition = 0;

        // The previous Star Power position, in measure ticks.
        this.previousStarPowerTickPosition = 0;

        this.starPowerTickActivationPosition = 0;
        this.starPowerTickEndPosition = 0;

        this.starPowerActivationTime = 0;
        this.starPowerEndTime = 0;

        this.baseTimeInStarPower = 0;

        this.starScoreThresholds = null;

        this.totalLanes = 0;
        this.currentLaneIndex = 0;
        this.requiredLaneNote = 0;
        this.nextTrillNote = 0;

        this.laneAutohitExpireTime = 0;

        this.treatChordAsSeparate = false;

        this.reRunHitLogic = false;

        this.isBot = false;

        this.inhibitCoda = false;

        this.playerNeedsRevive = false;
    }

    // ---- abstract members (see BaseEngineGeneric) ----
    // baseParameters (getter), baseStats (getter), noteCount (getter)

    get canStarPowerActivate() {
        return this.baseStats.starPowerTickAmount >= this.ticksPerHalfSpBar;
    }

    get isLaneActive() {
        return this.requiredLaneNote !== -1;
    }

    get currentCodaBonus() {
        if (this.codas.length === 0 || this.currentCodaIndex >= this.codas.length) {
            return 0;
        }

        return this.codas[this.currentCodaIndex].totalCodaBonus;
    }

    get codaSuccess() {
        return this.codas.length === 0 || (this.codas.length > 0 && this.currentCodaIndex < this.codas.length
            && this.codas[this.currentCodaIndex].success);
    }

    // Returns a copy of the EngineTimer struct
    getStarPowerWhammyTimer() {
        return this.starPowerWhammyTimer.clone();
    }

    // Gets the number of notes the engine recognizes in a specific note parent.
    // This number is determined by TreatChordAsSeparate.
    getNumberOfNotes(type) {
        return this.treatChordAsSeparate ? (type.childNotes.length + 1) | 0 : 1;
    }

    getCurrentTick(time) {
        return this.syncTrack.timeToTick(time);
    }

    update(time) {
        if (!this.isBot) {
            this.processInputs(time);
        }

        // (C# only logs a warning when the input queue was not fully cleared)

        this.runQueuedUpdates(time);
        this.runEngineLoop(time);
    }

    processInputs(time) {
        while (this.inputQueue.length > 0) {
            const input = this.inputQueue[0];

            // Stop here if the inputs are in the future
            if (input.time > time) {
                break;
            }

            // Dequeue this here so inputs that don't meet the above condition aren't completely skipped
            this.inputQueue.shift();

            // Skip inputs that are in the past
            if (input.time < this.currentTime) {
                continue;
            }

            this.runQueuedUpdates(input.time);

            // Update engine state with input.
            this.mutateStateWithInput(input);

            // Run the engine.
            this.runEngineLoop(input.time);

            // Skip non-input update if possible
            if (input.time === time) {
                return;
            }
        }
    }

    runQueuedUpdates(time) {
        this.generateAndSortQueuedUpdates(time);

        while (this._scheduledUpdates.length > 0) {
            const update = this._scheduledUpdates[0];

            // Skip updates that are in the past
            if (update.time < this.currentTime) {
                this._scheduledUpdates.shift();
                continue;
            }

            // There should be no scheduled updates for times beyond the one we want to update to
            if (update.time >= time) {
                break;
            }

            this.runEngineLoop(update.time);

            this._scheduledUpdates.shift();

            // Generate updates up to the next existing update.
            // This is done to handle any updates that need to be queued if something changes.
            // (For example: a sustain starting then ending within the range of already existing updates)
            if (this._scheduledUpdates.length > 0) {
                this.generateAndSortQueuedUpdates(this._scheduledUpdates[0].time);
            } else {
                this.generateAndSortQueuedUpdates(time);
            }
        }
    }

    generateAndSortQueuedUpdates(nextTime) {
        this.generateQueuedUpdates(nextTime);
        // C# List.Sort is unstable, but scheduled update times are unique (QueueUpdateTime drops
        // duplicates), so the order is fully determined.
        this._scheduledUpdates.sort((x, y) => (x.time < y.time ? -1 : x.time > y.time ? 1 : 0));
    }

    // protected abstract void UpdateBot(double time);

    generateQueuedUpdates(nextTime) {
    }

    // protected abstract void UpdateTimeVariables(double time);

    // Queue an input to be processed by the engine. C# takes `ref GameInput input` and may replace it;
    // here the (possibly replaced) input that was queued is returned. GameInput must come from
    // input/gameInput.js (its raw integer payload is preserved when the time is moved).
    queueInput(input) {
        // If the game attempts to queue an input that goes backwards in time, the engine
        // can't handle it and it will cause inconsistencies! In these rare cases, the
        // engine will be forced to move these times forwards a *tiny* bit to prevent
        // issues.

        // In the case that the queue is not in order...
        if (input.time < this.lastQueuedInputTime) {
            input = new input.constructor(this.lastQueuedInputTime, input.action, input.integer);
        }

        // In the case that the input is before the current time...
        if (input.time < this.currentTime) {
            input = new input.constructor(this.currentTime, input.action, input.integer);
        }

        this.inputQueue.push(input);
        this.lastQueuedInputTime = input.time;
        return input;
    }

    queueUpdateTime(time, reason) {
        // Ignore updates for the current time
        if (time === this.currentTime) {
            return;
        }

        // Disallow updates in the past
        if (time < this.currentTime) {
            return;
        }

        // Ignore duplicate updates
        for (const update of this._scheduledUpdates) {
            if (update.time === time) {
                return;
            }
        }

        this._scheduledUpdates.push(new EngineFrameUpdate(time, reason));
    }

    runEngineLoop(time) {
        do {
            this.reRunHitLogic = false;
            this.updateTimeVariables(time);

            this.updateStarPower();

            this.updateHitLogic(time);
        } while (this.reRunHitLogic);
    }

    reset(keepCurrentButtons = false) {
        this.noteIndex = 0;

        this.currentTime = DOUBLE_MIN_VALUE;
        this.lastUpdateTime = DOUBLE_MIN_VALUE;

        this.lastQueuedInputTime = DOUBLE_MIN_VALUE;

        this.currentTick = 0;
        this.lastTick = 0;

        this.currentSoloIndex = 0;
        this.currentStarIndex = 0;
        this.currentWaitCountdownIndex = 0;
        this.currentCodaIndex = 0;

        this.isSoloActive = false;
        this.isCodaActive = false;
        this.codaHasStarted = false;

        this.totalLanes = 0;
        this.requiredLaneNote = -1;
        this.nextTrillNote = -1;
        this.laneAutohitExpireTime = -1;

        this.isWaitCountdownActive = false;
        this.isStarPowerInputActive = false;
    }

    // protected abstract void MutateStateWithInput(GameInput gameInput);

    // protected abstract void UpdateHitLogic(double time);

    updateMultiplier() {
        this.baseStats.scoreMultiplier = Math.min(((this.baseStats.combo / 10) | 0) + 1, this.baseParameters.maxMultiplier);

        if (this.baseStats.isStarPowerActive) {
            this.baseStats.scoreMultiplier = Math.imul(this.baseStats.scoreMultiplier, 2);
        }

        this.rebaseSustains(this.currentTick);
    }

    updateBandMultiplier(multiplier) {
        this.baseStats.bandMultiplier = multiplier;
    }

    getStarPowerBarAmount() {
        return this.baseStats.starPowerTickAmount / this.ticksPerFullSpBar;
    }

    activateStarPower() {
        // I don't think RB quite did it this way, but we'll let players burn half a bar to revive bandmates
        // even if they are already in SP, so long as they have enough
        if (this.playerNeedsRevive && this.baseStats.starPowerTickAmount >= this.ticksPerHalfSpBar) {
            // Dock starpower and send revive event
            this.baseStats.starPowerTickAmount = (this.baseStats.starPowerTickAmount - this.ticksPerHalfSpBar) >>> 0;
            this.baseStats.starPowerRevives = (this.baseStats.starPowerRevives + 1) | 0;
            this.onPlayerRevived?.();
            return;
        }

        if (this.baseStats.isStarPowerActive) {
            return;
        }

        this.starPowerActivationTime = this.currentTime;
        this.starPowerTickActivationPosition = this.starPowerTickPosition;

        this.updateStarPowerEnds();

        this.baseStats.starPowerActivationCount = (this.baseStats.starPowerActivationCount + 1) | 0;

        this.baseStats.isStarPowerActive = true;

        this.updateMultiplier();

        this.onStarPowerStatus?.(true);
    }

    releaseStarPower() {
        this.baseStats.isStarPowerActive = false;

        const spTimeDelta = this.currentTime - this.starPowerActivationTime;
        this.baseStats.timeInStarPower = spTimeDelta + this.baseTimeInStarPower;

        this.baseTimeInStarPower = this.baseStats.timeInStarPower;

        this.updateMultiplier();

        this.onStarPowerStatus?.(false);
    }

    gainStarPower(ticks) {
        const prevTicks = this.baseStats.starPowerTickAmount;
        if (!this.baseStats.isStarPowerActive && prevTicks < this.ticksPerHalfSpBar
            && ((prevTicks + ticks) >>> 0) >= this.ticksPerHalfSpBar) {
            this.onStarPowerReady?.();
        }
        this.baseStats.starPowerTickAmount = (this.baseStats.starPowerTickAmount + ticks) >>> 0;

        // Limit amount of ticks to a full bar.
        if (this.baseStats.starPowerTickAmount > this.ticksPerFullSpBar) {
            this.baseStats.starPowerTickAmount = this.ticksPerFullSpBar;
        }

        // Add the amount of ticks gained to the total ticks gained
        this.baseStats.totalStarPowerTicks = (this.baseStats.totalStarPowerTicks + ticks) >>> 0;
        this.baseStats.totalStarPowerBarsFilled = this.baseStats.totalStarPowerTicks / this.ticksPerFullSpBar;

        if (this.baseStats.isStarPowerActive) {
            this.updateStarPowerEnds();
        }
    }

    updateStarPowerEnds() {
        this.starPowerTickEndPosition = (this.starPowerTickPosition + this.baseStats.starPowerTickAmount) >>> 0;
        this.starPowerEndTime = this.syncTrack.findMinTimeForMeasureTick(this.starPowerTickEndPosition);
    }

    // protected abstract void UpdateStarPower();

    // protected abstract void RebaseSustains(uint baseTick);

    // public abstract void AllowStarPower(bool isAllowed);

    // Resets the engine's state back to default and then processes the list of inputs up to the given time.
    // inputs: array of GameInput. Returns the input index that was processed up to.
    processUpToTime(time, inputs) {
        this.reset();

        let inputIndex = 0;
        for (const input of inputs) {
            if (input.time > time) {
                break;
            }

            this.inputQueue.push(input);
            inputIndex++;
        }

        this.update(time);

        return inputIndex;
    }

    // public abstract (double FrontEnd, double BackEnd) CalculateHitWindow();
    // (JS returns [frontEnd, backEnd])

    setSpeed(speed) {
        this.baseParameters.songSpeed = speed;
        this.baseParameters.hitWindow.scale = speed;

        this.starPowerWhammyTimer.setSpeed(speed);
    }

    // static StartTimer(ref EngineTimer timer, double startTime, double offset = 0): `timer` is mutated in place.
    static startTimer(timer, startTime, offset = 0) {
        if (offset > 0) {
            timer.startWithOffset(startTime, offset);
        } else {
            timer.start(startTime);
        }
    }

    // Instance alias so subclasses can call this.startTimer(...)
    startTimer(timer, startTime, offset = 0) {
        BaseEngine.startTimer(timer, startTime, offset);
    }

    static isTimeBetween(time, prevTime, nextTime) {
        return time > prevTime && time < nextTime;
    }

    isTimeBetween(time, prevTime, nextTime) {
        return time > prevTime && time < nextTime;
    }

    incrementCombo() {
        this.baseStats.combo = (this.baseStats.combo + 1) | 0;
        this.baseStats.maxCombo = Math.max(this.baseStats.maxCombo, this.baseStats.combo);
        this.onComboIncrement?.(this.baseStats.bandComboUnits);
    }

    resetCombo() {
        this.baseStats.combo = 0;
        this.onComboReset?.();
    }

    awardUnisonBonus() {
        this.gainStarPower(this.ticksPerQuarterSpBar);
        this.onUnisonBonusAwarded?.();
    }

    awardCodaBonus(success) {
        if (success) {
            this.baseStats.codaBonuses = (this.baseStats.codaBonuses + this.currentCodaBonus) | 0;
        }

        this.currentCodaIndex = (this.currentCodaIndex + 1) | 0;
        this.inhibitCoda = false;
    }

    playerHasFailed() {
        this.playerNeedsRevive = true;
    }

    playerHasRevived() {
        this.playerNeedsRevive = false;
    }
}
