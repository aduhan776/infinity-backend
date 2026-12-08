import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE (NEW): SAVE / UPDATE A PAUSED TEST DRAFT
// Cloud counterpart to the IndexedDB draft that was already being kept
// during a test (800ms debounce, local-only, same-device). Called by
// TestPortal every 20s while a test is in progress, and immediately (not
// debounced) when the student presses Pause/Save-for-Later — so a draft
// is resumable from any device, not just the one it was started on.
// Generic across test types (AI Labs and Test Series both use this same
// draft flow in the frontend) — named /api/tests/... rather than
// /api/ailabs/... for that reason, even though it lives near the AI Labs
// routes below.
// Upserts on `id` (the test's own id, same row a submit would later use)
// so repeated calls update the same draft row rather than creating new
// ones. Ownership is enforced via user_id on every write.
// ======================================================================
router.post('/api/tests/save-draft', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const {
      id, testId, title, timeLeft, rawSeconds, answers, timeTracker,
      lastIndex, currentSectionIdx, markedForReview, sectionTimeLeft,
      questionsList, sections, mode, time, questions, hasSectionalTiming
    } = req.body;

    if (!id || !testId) {
      return res.status(400).json({ success: false, error: "id and testId are required." });
    }

    const { error } = await supabase
      .from('test_sessions')
      .upsert({
        id,
        test_id: testId,
        user_id: studentId,
        title: title || 'Untitled Test',
        status: 'draft',
        score: 'Drafted',
        accuracy: 0,
        time_left: timeLeft,
        raw_seconds: rawSeconds,
        answers: answers || {},
        time_tracker: timeTracker || {},
        draft_meta: {
          lastIndex, currentSectionIdx, markedForReview, sectionTimeLeft,
          questions_list: questionsList, sections, mode, time, questions,
          hasSectionalTiming
        }
      });

    if (error) throw error;

    res.json({ success: true });

  } catch (error) {
    console.error("❌ Save Draft Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to save draft." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): LIST THIS STUDENT'S PAUSED DRAFTS (any test type)
// Library reads from here now instead of merging in an IndexedDB copy —
// Supabase is kept current by the periodic/immediate draft saves above,
// so it's fresh enough to be the only source, and it works from any device.
// ======================================================================
router.get('/api/tests/drafts', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified

    const { data, error } = await supabase
      .from('test_sessions')
      .select('*')
      .eq('user_id', studentId)
      .eq('status', 'draft')
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({ success: true, drafts: data || [] });

  } catch (error) {
    console.error("❌ Drafts Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch drafts." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): FETCH ONE DRAFT BY ITS TEST ID
// Used by TestPortal on reload/direct-URL when IndexedDB doesn't have this
// device's copy (a different device, or IndexedDB was cleared) — the
// fallback path to /api/tests/drafts above, which lists all of them.
// Matches on test_id (the id the URL and IndexedDB both key by), not the
// row's own primary key. Ownership-scoped: only this student's own draft.
// ======================================================================
router.get('/api/tests/drafts/by-test/:testId', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId } = req.params;

    const { data, error } = await supabase
      .from('test_sessions')
      .select('*')
      .eq('test_id', testId)
      .eq('user_id', studentId)
      .eq('status', 'draft')
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      return res.status(404).json({ success: false, error: "No draft found for this test." });
    }

    res.json({ success: true, draft: data });

  } catch (error) {
    console.error("❌ Single Draft Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch the draft." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): DELETE A DRAFT
// Called on submit (the draft becomes a submitted row instead) and on
// explicit "discard draft" from Library. Ownership-scoped so a student can
// only delete their own draft row.
// ======================================================================
router.delete('/api/tests/drafts/:draftId', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { draftId } = req.params;

    const { error } = await supabase
      .from('test_sessions')
      .delete()
      .eq('id', draftId)
      .eq('user_id', studentId)
      .eq('status', 'draft'); // never touch a submitted row through this route

    if (error) throw error;

    res.json({ success: true });

  } catch (error) {
    console.error("❌ Delete Draft Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete draft." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): DELETE A SUBMITTED TEST-SESSION (attempt history record)
// Separate from the draft-delete route above on purpose: that route only
// ever touches status='draft' rows (so a stray call can never wipe a real
// graded attempt), and this one only ever touches status='submitted' rows,
// for the same reason in reverse. Used by Library's "delete history record".
// ======================================================================
router.delete('/api/tests/history/:attemptId', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { attemptId } = req.params;

    const { error } = await supabase
      .from('test_sessions')
      .delete()
      .eq('id', attemptId)
      .eq('user_id', studentId)
      .eq('status', 'submitted'); // never touch a draft row through this route

    if (error) throw error;

    res.json({ success: true });

  } catch (error) {
    console.error("❌ Delete History Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete history record." });
  }
});

// ======================================================================
// 🧠 HELPER: Deep-strip correct answers from a mock_tests row's question
// content, handling BOTH shapes that exist in the table — flat
// questions_list (non-sectional tests) and sections[].questions
// (sectional tests). Used by /api/tests/load when reveal=false.
// ======================================================================
function stripMockTestAnswers(row) {
  const stripped = { ...row };

  if (Array.isArray(stripped.questions_list)) {
    stripped.questions_list = stripped.questions_list.map(q => {
      const { correct, correctOptionIndex, explanation, ...rest } = q;
      return rest;
    });
  }

  if (Array.isArray(stripped.sections)) {
    stripped.sections = stripped.sections.map(sec => {
      if (!Array.isArray(sec.questions)) return sec;
      return {
        ...sec,
        questions: sec.questions.map(q => {
          const { correct, correctOptionIndex, explanation, ...rest } = q;
          return rest;
        })
      };
    });
  }

  return stripped;
}

// ======================================================================
// 🎯 ROUTE 9 (NEW): BROWSE TEST SERIES — "Secure Test Delivery" for
// mock_tests. Returns every row's metadata (category/series/section
// structure, title, time, question count) but NEVER the actual question
// content — browsing the catalogue should never leak an entire table's
// worth of answer keys. Powers TestSeries.jsx's category/series/section
// tree, which only ever needs counts and titles to render.
// ======================================================================
router.get('/api/tests/browse', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('mock_tests')
      .select('id, category_name, series_name, sub_section, sub_group, title, questions, time, has_sectional_timing, created_at')
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({ success: true, tests: data || [] });

  } catch (error) {
    console.error("❌ Tests Browse Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to browse test series." });
  }
});

// ======================================================================
// 🎯 ROUTE 10 (NEW): LOAD A SINGLE TEST — "Secure Test Delivery" for
// mock_tests. reveal=false (default) strips answers, for starting/
// reattempting a test. reveal=true returns full data, for reviewing an
// already-completed attempt (post-hoc reveal is fine — the student
// already finished that attempt).
// ======================================================================
router.get('/api/tests/load', async (req, res) => {
  try {
    const { testId, reveal } = req.query;
    if (!testId) return res.status(400).json({ success: false, error: "testId missing bhai!" });

    const { data, error } = await supabase
      .from('mock_tests')
      .select('*')
      .eq('id', testId)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: "Test not found." });

    const responseTest = (reveal === 'true') ? data : stripMockTestAnswers(data);

    res.json({ success: true, test: responseTest });

  } catch (error) {
    console.error("❌ Test Load Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load test." });
  }
});

// ======================================================================
// 🎯 ROUTE 11 (NEW): TEST RANKINGS — Test Series mock tests only.
// Not applicable to AI Labs tests, since those are generated per-user and
// aren't a shared test other students also attempt.
//
// Ranking is by each student's BEST score across all their attempts on
// this test (combined, not per-attempt-number) — confirmed decision.
//
// Auth-gated (requireAuth) because this reveals other students' names —
// the ONLY place in this app where one user's data is shown to another,
// so it must never be reachable without a verified session. The actual
// cross-user read happens inside get_test_rankings(), a SECURITY DEFINER
// Postgres function whose EXECUTE privilege has been explicitly revoked
// from both anon and authenticated (verified via get_advisors) — so this
// backend route, using the service-role client, is the ONLY door into it.
//
// Response is intentionally narrow: only full_name + best_score per
// student for the top10 list, and rank/total_students for the caller's
// own standing. No user_id, no other profile fields, ever leave this route.
// ======================================================================
router.get('/api/tests/rankings', requireAuth, async (req, res) => {
  try {
    const { testId } = req.query;
    if (!testId) return res.status(400).json({ success: false, error: "testId missing bhai!" });

    const { data, error } = await supabase.rpc('get_test_rankings', { p_test_id: testId });
    if (error) throw error;

    const rankings = data || [];

    // top10: name + score only, nothing else.
    const top10 = rankings.slice(0, 10).map(row => ({
      full_name: row.full_name,
      best_score: row.best_score,
    }));

    // Find the calling (server-verified) user's own row, if they've
    // attempted this test at all. If they haven't, yourRank is null —
    // frontend should handle that as "you haven't attempted this test yet"
    // rather than showing a broken rank.
    const ownRow = rankings.find(row => row.user_id === req.verifiedUserId);
    const yourRank = ownRow
      ? { rank: ownRow.rank, total_students: ownRow.total_students, best_score: ownRow.best_score }
      : null;

    res.json({ success: true, top10, yourRank });

  } catch (error) {
    console.error("❌ Test Rankings Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load rankings." });
  }
});

export default router;
