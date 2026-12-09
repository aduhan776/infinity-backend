import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { NEUX_PER_BRAINFEED_SESSION, getNeuxBalance, spendNeux } from '../services/neux.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE (NEW): CHARGE NEUX FOR A BRAINFEED SESSION (called at load time, not at
// completion). Called once when a fresh 15-question batch loads, and
// again if the student uses "Load More" (max 2 calls per user-facing
// session, since Load More is capped at one use). Deducting at load time
// — rather than at completion — means a credit is spent the moment the
// questions are served, so a student can't dodge the charge by closing
// the tab before finishing. Each call is its own independent ledger row,
// even though multiple calls can share the same sessionUUID as their
// reference (both point to the same logical session).
// ======================================================================
// Shared helper: builds the same human-readable session label used both when
// a credit is deducted (credit_transactions.session_label) and when the
// session's own data is saved (brainfeed_sessions.session_label) — kept as
// one function so the two labels for the same session never drift apart.
function buildBrainfeedSessionLabel(exam, subjectSection, subject) {
  return [exam, subjectSection, subject].filter(Boolean).length > 0
    ? `${exam || 'BrainFeed'} — ${subjectSection || ''}${subject ? ': ' + subject : ''}`.trim()
    : 'BrainFeed Session';
}

router.post('/api/brainfeed/deduct-credit', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { sessionUUID, exam, subjectSection, subject } = req.body;

    if (!sessionUUID) {
      return res.status(400).json({ success: false, error: "sessionUUID is required." });
    }

    const sessionLabel = buildBrainfeedSessionLabel(exam, subjectSection, subject);
    const amount = NEUX_PER_BRAINFEED_SESSION;

    // once = false: Load More legitimately charges a second time with the
    // same sessionUUID as reference.
    const result = await spendNeux({
      userId: studentId,
      amount,
      feature: 'brainfeed',
      reference: sessionUUID,
      label: sessionLabel,
      once: false
    });

    // The questions were already delivered, so a failed charge is logged,
    // not returned as an error.
    if (!result.ok) {
      console.warn(`⚠️ NEUX charge skipped: user=${studentId} feature=brainfeed amount=${amount} reason=${result.reason}`);
      return res.json({ success: true, neuxBalance: result.balance, charged: 0 });
    }

    res.json({ success: true, neuxBalance: result.balance, charged: amount });

  } catch (error) {
    console.error("❌ Deduct BrainFeed Credit Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to deduct credit." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): SAVE / UPDATE A BRAINFEED SESSION'S DATA
// No credit logic here anymore (moved to /deduct-credit above, which runs
// at load time). This route just persists the session content:
//   - attempts_ledger upserts (submit-attempt) are completely untouched
//     and keep happening exactly as before, per-question, unrelated to this.
//   - question_ids + answers only — correct answers/explanations are
//     re-fetched from question_pool at revise-time (AnalysisPortal pattern).
//   - Updates the existing cumulative brainfeed_count/brainfeed_accuracy
//     columns on profiles (same aggregation math as before).
// INSERT-OR-UPDATE: the row's id is the client-generated sessionUUID
// (the same one used for the credit deduction reference above), not an
// auto-generated id. This lets "Save and Exit" create a partial row, and
// later completing that same session (after "Continue Session") update
// that same row instead of creating a duplicate.
// ======================================================================
router.post('/api/brainfeed/complete-session', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { sessionUUID, questionIds, answers, attempted, correct, isCompleted, exam, subjectSection, subject } = req.body;

    if (!sessionUUID) {
      return res.status(400).json({ success: false, error: "sessionUUID is required." });
    }
    if (!Array.isArray(questionIds) || !Array.isArray(answers)) {
      return res.status(400).json({ success: false, error: "questionIds and answers arrays are required." });
    }
    if (typeof attempted !== 'number' || typeof correct !== 'number') {
      return res.status(400).json({ success: false, error: "attempted and correct counts are required." });
    }
    if (attempted === 0) {
      return res.status(400).json({ success: false, error: "Nothing was attempted in this session." });
    }

    const sessionAccuracy = Math.round((correct / attempted) * 100);
    const sessionLabel = buildBrainfeedSessionLabel(exam, subjectSection, subject);

    // 🐛 FIX: if this session was already partially saved once (e.g. "Save and
    // Exit"), profiles.brainfeed_count/accuracy already counted that partial
    // attempt. Completing the same session later must apply only the DELTA
    // (attempted - previouslyAttempted), not the full new total again, or
    // those earlier questions get double-counted into the cumulative stats.
    const { data: existingSession } = await supabase
      .from('brainfeed_sessions')
      .select('score, answers')
      .eq('id', sessionUUID)
      .eq('user_id', studentId)
      .maybeSingle();

    const previouslyAttempted = existingSession
      ? (existingSession.answers || []).filter(a => a !== null && a !== undefined).length
      : 0;
    const previouslyCorrect = existingSession ? (existingSession.score || 0) : 0;

    // Insert-or-update keyed on the client-generated sessionUUID.
    // upsert() with an explicit id handles both "first save" (Save and Exit,
    // or a direct finish) and "second save" (finishing after a resume)
    // without us needing to check existence first.
    const { data: sessionRow, error: sessionErr } = await supabase
      .from('brainfeed_sessions')
      .upsert({
        id: sessionUUID,
        user_id: studentId,
        question_ids: questionIds,
        answers: answers,
        score: correct,
        accuracy: sessionAccuracy,
        is_completed: !!isCompleted,
        session_label: sessionLabel
      })
      .select()
      .single();

    if (sessionErr) throw sessionErr;

    // Cumulative stats update — now uses only the DELTA since the last save
    // of this same session, so a partial "Save and Exit" followed later by
    // a full completion doesn't double-count the questions from the first save.
    const deltaAttempted = Math.max(0, attempted - previouslyAttempted);
    const deltaCorrect = Math.max(0, correct - previouslyCorrect);

    const { data: profile, error: profileReadErr } = await supabase
      .from('profiles')
      .select('brainfeed_count, brainfeed_accuracy')
      .eq('id', studentId)
      .single();

    if (profileReadErr) throw profileReadErr;

    const oldAttempted = profile?.brainfeed_count || 0;
    const oldAccuracy = profile?.brainfeed_accuracy || 0;
    const oldCorrect = Math.round((oldAccuracy / 100) * oldAttempted);
    const newTotalQuestions = oldAttempted + deltaAttempted;
    const newTotalCorrect = oldCorrect + deltaCorrect;
    const newOverallAccuracy = newTotalQuestions > 0 ? Math.round((newTotalCorrect / newTotalQuestions) * 100) : 0;

    const { error: profileUpdateErr } = await supabase
      .from('profiles')
      .update({
        brainfeed_count: newTotalQuestions,
        brainfeed_accuracy: newOverallAccuracy
      })
      .eq('id', studentId);

    if (profileUpdateErr) throw profileUpdateErr;

    res.json({
      success: true,
      sessionId: sessionRow.id,
      metricsSummary: {
        sessionAccuracy,
        beforeAccuracy: oldAccuracy,
        newAccuracy: newOverallAccuracy,
        // 🆕 newTotalQuestions — the new lifetime brainfeed_count, mirroring
        // newAccuracy above. Added so the frontend's shared UserDataContext
        // can update its cached brainfeed_count locally right after a
        // session completes, instead of only Dashboard/Statistics picking
        // up the new value on their next independent fetch (which, now
        // that they read from shared context instead of fetching on every
        // visit, could otherwise mean a stale count until a reload).
        newTotalQuestions,
        attempted,
        correct
      }
    });

  } catch (error) {
    console.error("❌ Complete BrainFeed Session Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to save session." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): BEST-EFFORT SESSION SAVE VIA sendBeacon
// navigator.sendBeacon() cannot set custom headers (no Authorization
// header), so this route accepts the Supabase access token inside the
// JSON body instead and verifies it manually — same underlying check
// requireAuth does (supabase.auth.getUser(token)), just not as middleware.
// This exists purely so a tab close / app backgrounding mid-session can
// fire a save that actually has a chance of completing before the page
// is torn down (sendBeacon is designed to survive that, unlike fetch).
// Saves as incomplete (is_completed: false) — a genuine finish always
// goes through the normal /complete-session call above.
// ======================================================================
router.post('/api/brainfeed/beacon-save', async (req, res) => {
  try {
    const { accessToken, sessionUUID, questionIds, answers, attempted, correct, exam, subjectSection, subject } = req.body || {};

    if (!accessToken) {
      return res.status(401).json({ success: false, error: "Missing access token." });
    }

    const { data: authData, error: authErr } = await supabase.auth.getUser(accessToken);
    if (authErr || !authData?.user) {
      return res.status(401).json({ success: false, error: "Invalid or expired session." });
    }
    const studentId = authData.user.id; // ✅ server-verified, same as requireAuth

    if (!sessionUUID || !Array.isArray(questionIds) || !Array.isArray(answers)) {
      return res.status(400).json({ success: false, error: "sessionUUID, questionIds, and answers are required." });
    }
    if (typeof attempted !== 'number' || attempted === 0) {
      // Nothing was answered yet — nothing meaningful to save. Not an error,
      // just a no-op (e.g. the tab closed before the first answer was picked).
      return res.json({ success: true, skipped: true });
    }

    const safeCorrect = typeof correct === 'number' ? correct : 0;
    const sessionAccuracy = Math.round((safeCorrect / attempted) * 100);
    const sessionLabel = buildBrainfeedSessionLabel(exam, subjectSection, subject);

    const { error: sessionErr } = await supabase
      .from('brainfeed_sessions')
      .upsert({
        id: sessionUUID,
        user_id: studentId,
        question_ids: questionIds,
        answers: answers,
        score: safeCorrect,
        accuracy: sessionAccuracy,
        is_completed: false,
        session_label: sessionLabel
      });

    if (sessionErr) throw sessionErr;

    res.json({ success: true });

  } catch (error) {
    console.error("❌ Beacon Save Error:", error);
    // sendBeacon doesn't read the response anyway, but keep this consistent.
    res.status(500).json({ success: false, error: error.message || "Beacon save failed." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): BRAINFEED HISTORY — list past sessions + current NEUX balance
// Used by the "Revise Previous Sessions" card. Returns lightweight
// metadata only (no question content) so the list loads fast; full
// question data is fetched separately when the user opens a specific
// session to revise, via /api/pool/questions-by-ids (already exists).
// ======================================================================
router.get('/api/brainfeed/history', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified

    const { data: sessions, error: sessionsErr } = await supabase
      .from('brainfeed_sessions')
      .select('id, question_ids, answers, score, accuracy, created_at, is_completed, session_label')
      .eq('user_id', studentId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (sessionsErr) throw sessionsErr;

    const neuxBalance = await getNeuxBalance(studentId);

    const formattedSessions = (sessions || []).map(s => ({
      id: s.id,
      questionCount: Array.isArray(s.question_ids) ? s.question_ids.length : 0,
      questionIdsRaw: s.question_ids || [],
      answersRaw: s.answers || [],
      score: s.score,
      accuracy: s.accuracy,
      createdAt: s.created_at,
      isCompleted: !!s.is_completed,
      sessionLabel: s.session_label || 'BrainFeed Session'
    }));

    res.json({
      success: true,
      sessions: formattedSessions,
      neuxBalance
    });

  } catch (error) {
    console.error("❌ BrainFeed History Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch history." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): BRAINFEED QUESTIONS-BY-IDS (for Revise Previous Sessions)
// Same ownership-checked pattern as /api/pool/questions-by-ids above, but
// checks brainfeed_sessions instead of test_sessions — the two are kept
// as separate routes on purpose so the existing AI Labs route above stays
// completely untouched.
// ======================================================================
router.post('/api/brainfeed/questions-by-ids', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { sessionId, questionIds } = req.body;

    if (!sessionId || !Array.isArray(questionIds) || questionIds.length === 0) {
      return res.status(400).json({ success: false, error: "sessionId and a non-empty questionIds array are required." });
    }

    // Ownership check — this BrainFeed session must belong to the verified student.
    const { data: sessionRow, error: sessionErr } = await supabase
      .from('brainfeed_sessions')
      .select('id, user_id, question_ids')
      .eq('id', sessionId)
      .eq('user_id', studentId)
      .single();

    if (sessionErr || !sessionRow) {
      return res.status(403).json({ success: false, error: "This session does not belong to you, or could not be found." });
    }

    // Only ever fetch ids that are actually part of this owned session.
    const ownedIds = new Set((sessionRow.question_ids || []).map(String));
    const safeIds = questionIds.filter(id => ownedIds.has(String(id)));

    if (safeIds.length === 0) {
      return res.json({ success: true, questions: [] });
    }

    const { data: poolRows, error: poolErr } = await supabase
      .from('question_pool')
      .select('*')
      .in('id', safeIds);

    if (poolErr) throw poolErr;

    // Mark the ones this student has saved to their Library, so Revise can
    // show "Saved" instead of "Save". Best-effort: a failure here only
    // costs the badge, never the questions themselves.
    let savedIds = new Set();
    const { data: savedRows, error: savedErr } = await supabase
      .from('attempts_ledger')
      .select('question_id')
      .eq('student_id', studentId)
      .eq('saved', true)
      .in('question_id', safeIds);
    if (savedErr) console.warn("⚠️ BrainFeed saved-flag lookup failed:", savedErr.message);
    else savedIds = new Set((savedRows || []).map(r => String(r.question_id)));

    const questions = (poolRows || []).map(q => ({ ...q, saved: savedIds.has(String(q.id)) }));
    res.json({ success: true, questions });

  } catch (error) {
    console.error("❌ BrainFeed Questions-By-Ids Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch question content." });
  }
});

export default router;
