import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { AI_LOOKUP_CACHE_DAYS, AI_LOOKUP_DAILY_CAP, AI_LOOKUP_NOT_FOUND_CACHE_DAYS, aiLookupResponse, aiLookupsInFlight, cleanAiText, examSearchTokens, getExamPatternIndex, mapAiOptions, matchExamPatterns, runAiExamLookup, sortExamPatternRows, toExamPatternDetail, toExamPatternSummary } from '../services/examPatterns.js';
import { NEUX_PER_OBJECTIVE_QUESTION, getNeuxBalance } from '../services/neux.js';
import { UUID_RE } from '../services/textUtils.js';

const router = Router();

// Search runs as the student types (debounced on the client), so it gets
// a looser cap than build-test — it is a cheap in-memory lookup.
const rateLimitExamPatternSearch = createPerMinuteRateLimit('exam-pattern-search', 60);

// ----------------------------------------------------------------------
// 🎯 ROUTE: LIST ALL EXAM PATTERNS (for the Quick setup dropdown)
// ----------------------------------------------------------------------
router.get('/api/exam-patterns', requireAuth, async (req, res) => {
  try {
    const index = await getExamPatternIndex();
    const rows = sortExamPatternRows(index.entries.map(e => e.row));
    res.json({ success: true, patterns: rows.map(toExamPatternSummary) });
  } catch (error) {
    console.error("❌ Exam Pattern List Error:", error);
    res.status(500).json({ success: false, error: "Could not load the exam list. Please try again." });
  }
});

// ----------------------------------------------------------------------
// 🎯 ROUTE: SEARCH EXAM PATTERNS BY NAME
// GET /api/exam-patterns/search?q=cgl tier 2
// Response: { match: 'single' | 'multiple' | 'none', results: [summary] }
// Defined BEFORE /:id so "search" is never read as an id.
// ----------------------------------------------------------------------
router.get('/api/exam-patterns/search', requireAuth, rateLimitExamPatternSearch, async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < 2) {
      return res.status(400).json({ success: false, error: "Type at least 2 letters of the exam name." });
    }
    if (q.length > 80) {
      return res.status(400).json({ success: false, error: "That exam name is too long." });
    }

    const index = await getExamPatternIndex();
    const { match, rows } = matchExamPatterns(q, index);

    res.json({ success: true, match, results: rows.map(toExamPatternSummary) });
  } catch (error) {
    console.error("❌ Exam Pattern Search Error:", error);
    res.status(500).json({ success: false, error: "Could not search exams right now. Please try again." });
  }
});

// ----------------------------------------------------------------------
// 🎯 ROUTE: ONE EXAM PATTERN + WHAT IT WILL COST THIS STUDENT
// GET /api/exam-patterns/:id
// Phase 1 presets are Objective-only, so the cost is NEUX_PER_OBJECTIVE_QUESTION
// NEUX per question. This number is only for showing up front — build-test still
// enforces the real balance server-side on every batch.
// ----------------------------------------------------------------------
router.get('/api/exam-patterns/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(id)) {
      return res.status(400).json({ success: false, error: "Invalid exam id." });
    }

    const index = await getExamPatternIndex();
    const row = index.byId.get(id);
    if (!row) return res.status(404).json({ success: false, error: "Exam pattern not found." });

    const available = await getNeuxBalance(req.verifiedUserId); // ✅ server-verified

    // Exam patterns carry no per-section question type (all presets are
    // Objective), so every question is priced as Objective.
    const required = (Number(row.total_questions) || 0) * NEUX_PER_OBJECTIVE_QUESTION;

    res.json({
      success: true,
      pattern: toExamPatternDetail(row),
      credits: { required, available, sufficient: available >= required }
    });
  } catch (error) {
    console.error("❌ Exam Pattern Load Error:", error);
    res.status(500).json({ success: false, error: "Could not load this exam pattern. Please try again." });
  }
});

const rateLimitExamPatternAiLookup = createPerMinuteRateLimit('exam-pattern-ai-lookup', 5);
// ----------------------------------------------------------------------
// 🎯 ROUTE: AI LOOKUP FOR AN EXAM NOT IN THE TABLE
// POST /api/exam-patterns/ai-lookup
//   body: { q: string, round?: 1 | 2, skipTable?: boolean }
//   round 2 = the student tapped one of the "options" chips; Gemini must
//   then answer pattern or not_found (max two rounds of clarification).
// Response (success: true):
//   match 'single' | 'multiple'  -> results: [summary], open it / show chips
//   match 'options'              -> options: [{ label, patternId|null }]
//   match 'not_found'            -> "Aisa koi exam nahi mila"
//   match 'limit'                -> daily cap reached
// ----------------------------------------------------------------------
router.post('/api/exam-patterns/ai-lookup', requireAuth, rateLimitExamPatternAiLookup, async (req, res) => {
  try {
    const queryRaw = cleanAiText(req.body?.q, 80);
    const isFinalRound = Number(req.body?.round) === 2;
    // skipTable: the student saw the table's chips (e.g. "delhi police" ->
    // SSC CPO SI) and tapped "none of these". An EXACT table match still wins.
    const skipTable = req.body?.skipTable === true;
    const userId = req.verifiedUserId; // ✅ server-verified

    if (queryRaw.length < 3) {
      return res.status(400).json({ success: false, error: "Type at least 3 letters of the exam name." });
    }

    // 1) Table first.
    const index = await getExamPatternIndex();
    const tableHit = matchExamPatterns(queryRaw, index);
    const isExactTableHit = tableHit.match === 'single';
    if (tableHit.match !== 'none' && (!skipTable || isExactTableHit)) {
      return aiLookupResponse(res, { kind: 'table', rows: tableHit.rows, source: 'table' });
    }

    const queryNorm = examSearchTokens(queryRaw).join(' ');
    if (queryNorm.replace(/\s/g, '').length < 3) {
      return aiLookupResponse(res, { kind: 'not_found', source: 'table' });
    }
    const cacheKey = `${isFinalRound ? 'r2' : 'r1'}:${queryNorm}`;

    // 2) Recent answer for the same words (any student) — free, no Gemini.
    const since = new Date(Date.now() - AI_LOOKUP_CACHE_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data: cached, error: cacheErr } = await supabase
      .from('exam_pattern_lookups')
      .select('result, pattern_id, options, created_at')
      .eq('query_norm', queryNorm)
      .neq('result', 'error')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (cacheErr) throw cacheErr;

    if (cached) {
      if (cached.result === 'pattern' && cached.pattern_id && index.byId.get(cached.pattern_id)) {
        return aiLookupResponse(res, { kind: 'pattern', row: index.byId.get(cached.pattern_id), source: 'cache' });
      }
      if (cached.result === 'options' && !isFinalRound && Array.isArray(cached.options)) {
        // Re-map so a choice added to the table since then opens directly.
        return aiLookupResponse(res, { kind: 'options', options: mapAiOptions(cached.options.map(o => o.label), index), source: 'cache' });
      }
      // "not found" is only trusted for 7 days, so a real exam that Gemini
      // missed once is retried soon instead of staying blocked for a month.
      const notFoundFresh = Date.now() - new Date(cached.created_at).getTime() < AI_LOOKUP_NOT_FOUND_CACHE_DAYS * 24 * 60 * 60 * 1000;
      if (cached.result === 'not_found' && notFoundFresh) {
        return aiLookupResponse(res, { kind: 'not_found', source: 'cache' });
      }
      // A pattern row that was deleted, or cached options on round 2: ask Gemini again.
    }

    // 3) Same query already being looked up right now -> wait for it.
    if (aiLookupsInFlight.has(cacheKey)) {
      const shared = await aiLookupsInFlight.get(cacheKey);
      if (shared.kind === 'error') {
        return res.status(503).json({ success: false, error: "Exam pattern abhi nahi mil paya. Thodi der baad try karo." });
      }
      return aiLookupResponse(res, { ...shared, source: 'ai' });
    }

    // 4) Daily cap (failed Gemini calls do not count).
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: usedToday, error: countErr } = await supabase
      .from('exam_pattern_lookups')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .neq('result', 'error')
      .gte('created_at', dayAgo);
    if (countErr) throw countErr;

    if ((usedToday || 0) >= AI_LOOKUP_DAILY_CAP) {
      return res.json({
        success: true,
        match: 'limit',
        source: 'ai',
        results: [],
        message: "Aaj ke naye exam lookups ki limit poori ho gayi. Kal try karo, ya list mein se koi exam chuno."
      });
    }

    // 5) Gemini.
    const lookup = runAiExamLookup({ userId, queryRaw, queryNorm, isFinalRound });
    aiLookupsInFlight.set(cacheKey, lookup);
    let outcome;
    try {
      outcome = await lookup;
    } finally {
      aiLookupsInFlight.delete(cacheKey);
    }

    if (outcome.kind === 'error') {
      return res.status(503).json({ success: false, error: "Exam pattern abhi nahi mil paya. Thodi der baad try karo." });
    }
    return aiLookupResponse(res, { ...outcome, source: 'ai' });
  } catch (error) {
    console.error("❌ Exam AI Lookup Error:", error);
    res.status(500).json({ success: false, error: "Could not look up this exam right now. Please try again." });
  }
});

export default router;
