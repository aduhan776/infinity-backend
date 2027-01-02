import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { trimPhotos } from '../services/photoSpace.js';
import { findAttempt, isAttemptIdFor, readAttempt, readQuestionStats, submitAttempt } from '../services/attempts.js';

const router = Router();

// ======================================================================
// 📝 SUBMIT A TEST (31 Dec 2026)
// POST /api/tests/submit { attemptId, testId, answers, uploads, timeTracker, rawSeconds }
// The only way an attempt gets into test_sessions. The browser sends what the
// student did; the server loads the paper, marks it, saves the attempt and
// only then answers with the score, the right answers and the explanations.
//   answers      { "0": 2, "4": "text" }  by place in the paper (0 = first question):
//                option number, or the text of a written answer
//   uploads      { "4": [{ name, type, path }] }  photos of written answers
//   attemptId    "<test id>_<time in ms>", made once when the test starts.
//                Sending the same attempt again returns the saved result, so a
//                second press or a lost connection never makes a second attempt.
// Written answers must have been checked before: routes/subjective.js.
// ======================================================================
router.post('/api/tests/submit', requireAuth, createPerMinuteRateLimit('submit-test', 20), async (req, res) => {
  try {
    const result = await submitAttempt(req.verifiedUserId, req.body || {});
    if (!result.ok) {
      const { status, ok, ...rest } = result; // eslint-disable-line no-unused-vars
      return res.status(status).json({ success: false, ...rest });
    }
    const { view, alreadySaved } = result;
    if (!alreadySaved) console.log(`📝 Attempt saved: ${view.attempt.id} score=${view.attempt.score}`);
    res.json({ success: true, alreadySaved, ...view });
    if (!alreadySaved && Object.keys(view.attempt.uploads || {}).length) trimPhotos();
  } catch (error) {
    console.error("❌ Submit Test Error:", error);
    res.status(500).json({ success: false, error: "Your test could not be saved right now. Please try again." });
  }
});

// ======================================================================
// 📖 ONE SAVED ATTEMPT WITH THE RIGHT ANSWERS
// GET /api/tests/attempts/:attemptId — only the student's own, submitted
// attempt. The one place that shows the answer key of a paper after the test.
// ======================================================================
router.get('/api/tests/attempts/:attemptId', requireAuth, async (req, res) => {
  try {
    const view = await readAttempt(req.verifiedUserId, req.params.attemptId);
    if (!view) return res.status(404).json({ success: false, error: "This test attempt was not found in your account." });
    if (view.paperGone) return res.status(404).json({ success: false, error: "This test was removed, so its questions cannot be shown any more." });
    res.json({ success: true, ...view });
  } catch (error) {
    console.error("❌ Read Attempt Error:", error);
    res.status(500).json({ success: false, error: "This attempt could not be loaded right now. Please try again." });
  }
});

// ======================================================================
// ⏱️ AVERAGE TIME AND "GOT IT RIGHT" PER QUESTION (Solutions)
// GET /api/tests/attempts/:attemptId/question-stats — numbers only, and only
// for a student who has submitted this paper.
// ======================================================================
router.get('/api/tests/attempts/:attemptId/question-stats', requireAuth, async (req, res) => {
  try {
    const stats = await readQuestionStats(req.verifiedUserId, req.params.attemptId);
    if (!stats) return res.status(404).json({ success: false, error: "This test attempt was not found in your account." });
    res.json({ success: true, stats });
  } catch (error) {
    console.error("❌ Question Stats Error:", error);
    res.status(500).json({ success: false, error: "The average times could not be loaded right now." });
  }
});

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
// One row per student and test. The row id is made here: with the test id as
// row id (until 31 Dec 2026) two students who paused the same Test Series
// paper overwrote each other's draft.
// ======================================================================
const draftIdOf = (studentId, testId) => `draft:${studentId}:${testId}`;

// Limits, so that nobody can fill the database (2 Jan 2027). A usual draft has
// about 50 KB and the app saves about once a minute. `limit` tells the app that
// trying again does not help: it shows the text to the student.
const MAX_DRAFTS = 50;
const MAX_DRAFT_BYTES = 2 * 1024 * 1024;
const MAX_TEST_ID_LENGTH = 200;

// The paused tests that must go before this one fits, oldest first. Usually
// none; a test that is paused already always fits.
async function draftsInTheWay(studentId, testId) {
  const { data, error } = await supabase.from('test_sessions').select('id, test_id, title')
    .eq('user_id', studentId).eq('status', 'draft').order('created_at');
  if (error) throw error;
  if (data.some(d => d.test_id === testId)) return [];
  return data.slice(0, Math.max(0, data.length - MAX_DRAFTS + 1));
}

router.post('/api/tests/save-draft', requireAuth, createPerMinuteRateLimit('save-draft', 20), async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const {
      testId, attemptId, title, timeLeft, rawSeconds, answers, timeTracker,
      lastIndex, currentSectionIdx, markedForReview, sectionTimeLeft,
      questionsList, sections, mode, time, questions, hasSectionalTiming
    } = req.body;

    if (!testId || typeof testId !== 'string' || testId.length > MAX_TEST_ID_LENGTH) {
      return res.status(400).json({ success: false, error: "testId is required." });
    }
    // A save that was still on its way when the test was submitted must not
    // bring the finished test back as a paused one.
    if (isAttemptIdFor(attemptId, testId) && await findAttempt(attemptId)) {
      return res.json({ success: true, skipped: true });
    }
    if (Buffer.byteLength(JSON.stringify(req.body)) > MAX_DRAFT_BYTES) {
      return res.status(413).json({ success: false, limit: true, error: "This test is too big to be saved for later. Please finish and submit it now." });
    }
    // The oldest paused test makes room, but only when the student presses "Save
    // for later" (makeRoom). The app also saves by itself every minute: that must
    // not delete a paused test for one that is perhaps finished in an hour.
    const inTheWay = await draftsInTheWay(studentId, testId);
    if (inTheWay.length && req.body.makeRoom !== true) return res.json({ success: false, full: true });

    const { error } = await supabase
      .from('test_sessions')
      .upsert({
        id: draftIdOf(studentId, testId),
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
          hasSectionalTiming, attemptId
        }
      });

    if (error) throw error;

    // Only now that the new one is safe.
    if (inTheWay.length) {
      const { error: deleteError } = await supabase.from('test_sessions').delete()
        .in('id', inTheWay.map(d => d.id)).eq('user_id', studentId).eq('status', 'draft');
      if (deleteError) console.error("❌ Oldest paused test not deleted:", deleteError.message);
    }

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
// "Discard draft" in the Library, by the id of the test. (A submit removes the
// draft itself, see save_test_attempt.) Only ever the student's own draft.
// ======================================================================
router.delete('/api/tests/drafts/:testId', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId } = req.params;

    const { error } = await supabase
      .from('test_sessions')
      .delete()
      .eq('test_id', testId)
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
// The student's place in the ranking stays (table test_ranks): otherwise
// deleting the first attempt would give a new "first" attempt.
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
// (sectional tests). Used by /api/tests/load.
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
// 🎯 ROUTE 10: LOAD A TEST SERIES PAPER to start or repeat it. Only for a
// signed-in student and never with answers, whatever the request asks for.
// The answers come with a saved attempt: /api/tests/submit, /api/tests/attempts.
// ======================================================================
router.get('/api/tests/load', requireAuth, async (req, res) => {
  try {
    const { testId } = req.query;
    if (!testId) return res.status(400).json({ success: false, error: "testId missing bhai!" });

    const { data, error } = await supabase
      .from('mock_tests')
      .select('*')
      .eq('id', testId)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: "Test not found." });

    res.json({ success: true, test: stripMockTestAnswers(data) });

  } catch (error) {
    console.error("❌ Test Load Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load test." });
  }
});

// ======================================================================
// 🎯 ROUTE 11: TEST RANKINGS — Test Series papers only (an AI Labs test is
// made for one student, so there is nobody to compare with).
//
// Only the FIRST attempt of each student counts (Aryan, 31 Dec 2026): after it
// the student has seen the answers. The scores are in test_ranks, one row per
// student and paper, written by save_test_attempt and never changed.
//
// requireAuth because this shows other students' names: the only place in the
// app where one student's data reaches another. Only name and score leave it.
// ======================================================================
router.get('/api/tests/rankings', requireAuth, async (req, res) => {
  try {
    const { testId } = req.query;
    if (!testId) return res.status(400).json({ success: false, error: "testId missing bhai!" });

    const { data, error } = await supabase.rpc('get_test_ranking', { p_test_id: testId, p_user: req.verifiedUserId });
    if (error) throw error;

    const top10 = (data?.top10 || []).map(row => ({ rank: row.rank, full_name: row.full_name, score: row.score, me: row.me === true }));
    const own = data?.yourRank; // null = not attempted yet
    const yourRank = own ? { rank: own.rank, total_students: own.total_students, full_name: own.full_name, score: own.score } : null;

    // Average and highest marks of the same first attempts; null = nobody yet.
    const mark = (value) => (value === null || value === undefined ? null : Number(value));
    res.json({ success: true, top10, yourRank, average: mark(data?.average), highest: mark(data?.highest) });

  } catch (error) {
    console.error("❌ Test Rankings Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load rankings." });
  }
});

export default router;
