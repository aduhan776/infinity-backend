import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { NEUX_PER_OBJECTIVE_QUESTION, NEUX_PER_SUBJECTIVE_QUESTION, getNeuxBalance, spendNeux } from '../services/neux.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE (NEW): CAN THIS PAPER BE AFFORDED?
// AI Labs generates a long paper in batches, and build-test gates each
// batch on its own cost. That alone would let a student get halfway
// through a 100-question paper before running out, so the client asks
// this first with the total for the whole paper — either the entire test
// is affordable and gets built, or nothing is generated at all.
// ======================================================================
router.post('/api/ailabs/check-credits', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const objCount = Number(req.body?.objectiveCount) || 0;
    const subCount = Number(req.body?.subjectiveCount) || 0;
    const required = (objCount * NEUX_PER_OBJECTIVE_QUESTION) + (subCount * NEUX_PER_SUBJECTIVE_QUESTION);

    const available = await getNeuxBalance(studentId);

    res.json({
      success: true,
      sufficient: available >= required,
      available,
      required
    });

  } catch (error) {
    console.error("❌ AI Labs Credit Check Error:", error);
    res.status(500).json({ success: false, error: error.message || "Could not check your credits." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): DEDUCT AI LABS CREDITS
// AI Labs bills per QUESTION from the shared NEUX wallet (BrainFeed bills
// NEUX_PER_BRAINFEED_SESSION per 15-question session from the same wallet).
//   1 Objective question  = NEUX_PER_OBJECTIVE_QUESTION  (1 NEUX)
//   1 Subjective question = NEUX_PER_SUBJECTIVE_QUESTION (2 NEUX) (generation +
//                           image evaluation + feedback costs roughly double)
// Called only AFTER a generation run fully succeeds, so a failed or
// partially-failed run never costs the student anything. The counts come
// from the questions that were actually produced, not what was requested.
// ======================================================================
router.post('/api/ailabs/deduct-credit', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId, testTitle, objectiveCount, subjectiveCount } = req.body;

    const objCount = Number(objectiveCount) || 0;
    const subCount = Number(subjectiveCount) || 0;

    if (!testId) {
      return res.status(400).json({ success: false, error: "testId is required." });
    }
    if (objCount === 0 && subCount === 0) {
      return res.status(400).json({ success: false, error: "Nothing was generated — nothing to charge for." });
    }

    const totalCost = (objCount * NEUX_PER_OBJECTIVE_QUESTION) + (subCount * NEUX_PER_SUBJECTIVE_QUESTION);

    // once = true: a retried call for the same testId must never double-charge.
    const result = await spendNeux({
      userId: studentId,
      amount: totalCost,
      feature: 'ai_labs',
      reference: testId,
      label: testTitle || 'AI Labs Test',
      once: true
    });

    // The questions were already delivered, so a failed charge is logged,
    // not returned as an error.
    if (!result.ok) {
      console.warn(`⚠️ NEUX charge skipped: user=${studentId} feature=ai_labs amount=${totalCost} reason=${result.reason}`);
      return res.json({ success: true, neuxBalance: result.balance, charged: 0 });
    }

    res.json({ success: true, neuxBalance: result.balance, charged: totalCost });

  } catch (error) {
    console.error("❌ Deduct AI Labs Credit Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to deduct credits." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): SAVE A GENERATED AI LABS TEST
// Generated tests used to live only in IndexedDB, which meant a test built
// on one device couldn't be opened on another, and a generated-but-never-
// attempted test left the credit ledger's `reference` pointing at nothing.
// This stores the full structure (timing, marks, section layout, question
// types) so the test can be reconstructed anywhere, and can be re-attempted.
// It deliberately lives in its OWN table rather than test_sessions: that
// table is read by Library, Statistics, Dashboard, Profile, TestSeries and
// AnalysisPortal as a list of *attempts*, so dropping never-attempted rows
// into it would corrupt every one of those counts and listings.
// ======================================================================
router.post('/api/ailabs/save-generated-test', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId, title, questionIds, testStructure } = req.body;

    if (!testId || !testStructure) {
      return res.status(400).json({ success: false, error: "testId and testStructure are required." });
    }

    const { error } = await supabase
      .from('ai_generated_tests')
      .upsert({
        id: testId,
        user_id: studentId,
        title: title || 'AI Labs Test',
        question_ids: questionIds || [],
        test_structure: testStructure,
        is_attempted: false
      });

    if (error) throw error;

    res.json({ success: true });

  } catch (error) {
    console.error("❌ Save Generated Test Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to save generated test." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): MARK A GENERATED TEST AS ATTEMPTED
// Called by TestPortal right after a successful attempt submission, so the
// "tests you generated but haven't taken yet" list stays accurate.
// ======================================================================
router.post('/api/ailabs/mark-attempted', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId } = req.body;

    if (!testId) {
      return res.status(400).json({ success: false, error: "testId is required." });
    }

    const { error } = await supabase
      .from('ai_generated_tests')
      .update({ is_attempted: true })
      .eq('id', testId)
      .eq('user_id', studentId);

    if (error) throw error;

    res.json({ success: true });

  } catch (error) {
    console.error("❌ Mark Attempted Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to mark test as attempted." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): LIST GENERATED AI LABS TESTS
// Backs the future "your generated tests" screen. Returns metadata plus the
// stored structure, so a test can be reopened on any device.
// ======================================================================
router.get('/api/ailabs/generated-tests', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified

    const { data, error } = await supabase
      .from('ai_generated_tests')
      .select('id, title, question_ids, test_structure, is_attempted, created_at')
      .eq('user_id', studentId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw error;

    res.json({ success: true, tests: data || [] });

  } catch (error) {
    console.error("❌ Generated Tests Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch generated tests." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): FETCH ONE GENERATED AI LABS TEST BY ID
// Supabase is now the ONLY place an AI Labs test's structure lives (IndexedDB
// was removed — it couldn't survive a different device/browser, or even the
// same browser if the local store hadn't been created there yet). TestPortal
// calls this on any direct URL / reload of an AI-FULL-*/AI-TOPIC-* test id.
// Scoped to the owning user_id so one student can't load another's test by
// guessing an id.
// ======================================================================
router.get('/api/ailabs/generated-tests/:testId', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId } = req.params;

    if (!testId) {
      return res.status(400).json({ success: false, error: "testId is required." });
    }

    const { data, error } = await supabase
      .from('ai_generated_tests')
      .select('id, title, question_ids, test_structure, is_attempted, created_at')
      .eq('id', testId)
      .eq('user_id', studentId)
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, error: "This AI test was not found, or does not belong to you." });
    }

    res.json({ success: true, test: data });

  } catch (error) {
    console.error("❌ Single Generated Test Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch the generated test." });
  }
});

export default router;
