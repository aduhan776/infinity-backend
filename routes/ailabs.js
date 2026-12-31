import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { NEUX_PER_OBJECTIVE_QUESTION, NEUX_PER_SUBJECTIVE_QUESTION, getNeuxBalance, getReservation, markReservationFailed, refundReservation, settleReservation } from '../services/neux.js';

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
// 🎯 ROUTE: DEDUCT AI LABS CREDITS — RETIRED
// Charging now happens on the server inside /api/pool/get-questions,
// before any question is made (see services/neux.js). This route only
// answers so an old open tab doesn't show an error; it charges nothing.
// ======================================================================
router.post('/api/ailabs/deduct-credit', requireAuth, async (req, res) => {
  try {
    const neuxBalance = await getNeuxBalance(req.verifiedUserId);
    res.json({ success: true, neuxBalance, charged: 0 });
  } catch (error) {
    console.error("❌ Deduct AI Labs Credit (retired) Error:", error);
    res.status(500).json({ success: false, error: "Could not read your balance." });
  }
});

// ======================================================================
// 🎯 ROUTE: RELEASE AN UNFINISHED AI LABS PAPER
// POST /api/ailabs/release-paper { testId }
// The frontend calls this when it gives up on a paper (a batch failed or
// kept coming back short). The paper is refunded in full only when the
// SERVER itself saw it fail or come back short (failure_seen), or when
// not a single question was delivered — so a client cannot take
// questions and then ask for its money back.
// ======================================================================
router.post('/api/ailabs/release-paper', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const testId = String(req.body?.testId || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(testId)) {
      return res.status(400).json({ success: false, error: "testId is required." });
    }

    const r = await getReservation({ userId: studentId, feature: 'ai_labs', reference: testId });
    if (!r) return res.json({ success: true, refunded: false, neuxBalance: await getNeuxBalance(studentId) });
    if (r.status === 'refunded') return res.json({ success: true, refunded: false, alreadyRefunded: true, neuxBalance: await getNeuxBalance(studentId) });

    const nothingDelivered = (r.obj_served + r.sub_served) === 0;
    if (r.failure_seen || nothingDelivered) {
      const out = await refundReservation({ userId: studentId, feature: 'ai_labs', reference: testId });
      console.log(`💎 NEUX refund (release-paper): user=${studentId} ai_labs ref=${testId} refunded=${out.refunded} balance=${out.balance}`);
      return res.json({ success: true, refunded: out.refunded, neuxBalance: out.balance });
    }

    // No failure seen by the server: only the questions never delivered come back.
    const out = await settleReservation({ userId: studentId, feature: 'ai_labs', reference: testId });
    res.json({ success: true, refunded: false, refundedUnused: out.refund, neuxBalance: out.balance });

  } catch (error) {
    console.error("❌ Release Paper Error:", error);
    res.status(500).json({ success: false, error: "Could not release this test." });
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

    // The id comes from the browser ("AI-TOPIC-<time>"): never write over a
    // paper that belongs to somebody else.
    const { data: taken, error: takenErr } = await supabase
      .from('ai_generated_tests').select('user_id').eq('id', testId).maybeSingle();
    if (takenErr) throw takenErr;
    if (taken && taken.user_id !== studentId) throw new Error("This test could not be saved. Please create it again.");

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

    // The paper is final now: give back the NEUX for any questions that were
    // paid for but never delivered (e.g. a section that came back short).
    let settled = null;
    try {
      settled = await settleReservation({ userId: studentId, feature: 'ai_labs', reference: String(testId) });
      if (settled.refund > 0) console.log(`💎 NEUX unused refund: user=${studentId} ai_labs ref=${testId} refund=${settled.refund} balance=${settled.balance}`);
    } catch (settleErr) {
      console.error(`❌ NEUX settle failed: user=${studentId} ai_labs ref=${testId}`, settleErr);
    }

    res.json({ success: true, refundedUnused: settled?.refund || 0, neuxBalance: settled?.balance });

  } catch (error) {
    console.error("❌ Save Generated Test Error:", error);
    // The paper could not be stored, so the student can never open it: a
    // server-side failure, which makes the whole paper refundable.
    const ref = String(req.body?.testId || '');
    if (/^[A-Za-z0-9_.:-]{1,200}$/.test(ref)) {
      await markReservationFailed({ userId: req.verifiedUserId, feature: 'ai_labs', reference: ref }).catch(() => {});
    }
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
