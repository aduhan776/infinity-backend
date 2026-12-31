import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { getNeuxBalance } from '../services/neux.js';

const router = Router();

// AI Labs tests are ordered in routes/orders.js and built by the server
// (services/orders/build.js); these routes only read them.

// ======================================================================
// 🎯 ROUTE: DEDUCT AI LABS CREDITS — RETIRED
// Charging now happens on the server when a test is ordered
// (routes/orders.js). This route only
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
