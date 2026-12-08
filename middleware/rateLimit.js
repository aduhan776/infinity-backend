// 🚦 PER-MINUTE RATE LIMITING (in-memory, per verified user)
// This is a burst-friendly cap — NOT a per-call cooldown. A single user
// action (e.g. generating a 100-question paper, or submitting a test with
// many Subjective questions) can legitimately fire several sequential
// batch calls in a few seconds. A flat "N seconds between any two calls"
// cooldown would make that impossible. Instead we cap total calls to a
// route within a rolling 60-second window per user — bursts are fine,
// sustained abuse is not. Pre-paid model: the student has already paid
// for their credit balance before any of these routes run, so this exists
// to protect infra/Gemini-side rate limits, not to prevent revenue loss.
// In-memory is sufficient here — if the server restarts, counters simply
// reset, which is an acceptable (and rare) edge case for a soft cap.
const rateLimitBuckets = new Map(); // key: `${routeName}:${userId}` -> { count, windowStart }

export function createPerMinuteRateLimit(routeName, maxCallsPerMinute) {
  return function rateLimit(req, res, next) {
    const userId = req.verifiedUserId;
    const key = `${routeName}:${userId}`;
    const now = Date.now();
    const windowMs = 60 * 1000;

    const bucket = rateLimitBuckets.get(key);

    if (!bucket || now - bucket.windowStart >= windowMs) {
      // Fresh window.
      rateLimitBuckets.set(key, { count: 1, windowStart: now });
      return next();
    }

    if (bucket.count >= maxCallsPerMinute) {
      const secondsLeft = Math.ceil((windowMs - (now - bucket.windowStart)) / 1000);
      return res.status(429).json({
        success: false,
        error: `Too many requests — please wait ${secondsLeft}s before trying again.`
      });
    }

    bucket.count += 1;
    next();
  };
}

export function tryConsumeRateToken(routeName, userId, maxPerMinute) {
  const key = `${routeName}:${userId}`;
  const now = Date.now();
  const bucket = rateLimitBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= 60 * 1000) {
    rateLimitBuckets.set(key, { count: 1, windowStart: now });
    return true;
  }
  if (bucket.count >= maxPerMinute) return false;
  bucket.count += 1;
  return true;
}
