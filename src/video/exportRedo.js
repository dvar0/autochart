// Runs export attempts for one clip: an encode that comes out over its size
// ceiling is redone at a lower bitrate, up to three tries; a file over the
// ceiling is never delivered. The sheet passes the plan's ceiling (20 MB for
// Discord, a length-based ceiling for Balanced and High); tests pass a lower
// budget and their own runAttempt (or the desktop main-process redo) to prove
// the redo path on real encodes.
import { DISCORD_MAX_BYTES, maxSizeText, retryPlan } from "./budget.js";

function tooLargeError(maxBytes, quality) {
  const error = new Error(`This clip is too long to fit in ${maxSizeText(maxBytes)}. Try a shorter range.`);
  error.code = "videoTooLarge";
  error.maxBytes = maxBytes;
  error.quality = quality || "";
  return error;
}

/**
 * @param {object} args
 * @param {(plan: object, options: { onProgress: Function, maxBytes: number }) => Promise<object>} args.runAttempt
 * @param {object} args.plan first attempt's plan
 * @param {number} [args.maxBytes] size budget (bytes)
 * @param {number} [args.maxAttempts] total tries (default 3)
 * @param {(progress: object, attempt: number) => void} [args.onProgress]
 * @param {(attempt: number, plan: object) => void} [args.onAttempt]
 * @returns {Promise<{ result: object, attempts: { plan: object, result: object }[] }>}
 */
export async function runWithBudgetRedo({
  runAttempt,
  plan,
  maxBytes = plan?.maxBytes || DISCORD_MAX_BYTES,
  maxAttempts = 3,
  onProgress,
  onAttempt,
}) {
  const attempts = [];
  let attemptPlan = plan;
  const tries = Math.max(1, Math.floor(maxAttempts) || 3);
  const limit = Math.max(1, Number(maxBytes) || Number(plan?.maxBytes) || DISCORD_MAX_BYTES);
  for (let attempt = 0; attempt < tries; attempt += 1) {
    onAttempt?.(attempt, attemptPlan);
    const result = await runAttempt(attemptPlan, {
      maxBytes: limit,
      onProgress: (progress) => onProgress?.(progress, attempt),
    });
    attempts.push({ plan: attemptPlan, result });
    if (!(result.sizeBytes > limit)) return { result, attempts };
    if (attempt + 1 >= tries) {
      const error = tooLargeError(limit, plan?.quality || plan?.preset);
      error.attempts = attempts;
      throw error;
    }
    attemptPlan = retryPlan(attemptPlan, { maxBytes: limit, actualBytes: result.sizeBytes });
  }
  const error = tooLargeError(limit, plan?.quality || plan?.preset);
  error.attempts = attempts;
  throw error;
}
