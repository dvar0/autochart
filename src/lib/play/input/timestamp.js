// Input timestamps. Events carry a DOMHighResTimeStamp in the performance.now() base; this normalises the odd
// ones (epoch based timestamps from older engines, zero, or a time in the future) so the clock can trust them.

/**
 * @param {number} ts   the event's timeStamp (ms)
 * @param {number} now  performance.now() when the event was handled (ms)
 * @returns {number}    a performance.now()-based ms time, never later than `now`
 */
export function eventTime(ts, now, timeOrigin = typeof performance !== "undefined" ? performance.timeOrigin : 0) {
  let t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return now;
  if (t > 1e12 && timeOrigin) t -= timeOrigin; // epoch milliseconds
  if (t > now) return now; // the clock cannot run ahead of the handler
  if (t < now - 5000) return now; // stale or foreign base
  return t;
}
