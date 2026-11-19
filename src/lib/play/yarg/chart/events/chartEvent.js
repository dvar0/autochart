// Ported from YARG.Core Chart/Events/ChartEvent.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

export class ChartEvent {
    constructor(time, timeLength, tick, tickLength) {
        this.time = time;
        this.timeLength = timeLength;
        this.tick = tick >>> 0;
        this.tickLength = tickLength >>> 0;
    }

    get timeEnd() {
        return this.time + this.timeLength;
    }

    get tickEnd() {
        return (this.tick + this.tickLength) >>> 0;
    }

    // ChartEvent.Equals(ChartEvent)
    equalsEvent(other) {
        return this.time === other.time &&
            this.timeLength === other.timeLength &&
            this.tick === other.tick &&
            this.tickLength === other.tickLength;
    }

    // static FilterByInterval<T>(List<T>, double, Func<T,T,bool>?)
    static filterByInterval(events, interval, isDuplicate = null) {
        if (events.length === 0) return events;
        const filtered = [events[0]];
        for (let i = 1; i < events.length; i++) {
            const current = events[i];
            const previous = filtered[filtered.length - 1];
            const timeDelta = current.time - previous.time;
            const isWithinInterval = timeDelta > 0 && timeDelta < interval;
            const shouldSkipDuplicate = isDuplicate != null && isDuplicate(current, previous);
            if (!isWithinInterval && !shouldSkipDuplicate) filtered.push(current);
        }
        return filtered;
    }
}
