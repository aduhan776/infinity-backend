import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { getNeuxBalance } from '../services/neux.js';
import { UUID_RE } from '../services/textUtils.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE: BRAINFEED CHARGE — RETIRED (see note above the route below)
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

// Charging now happens on the server inside /api/pool/get-questions,
// before any question is made (see services/neux.js). This retired route
// only answers so an old open tab doesn't show an error; it charges nothing.
router.post('/api/brainfeed/deduct-credit', requireAuth, async (req, res) => {
  try {
    const neuxBalance = await getNeuxBalance(req.verifiedUserId);
    res.json({ success: true, neuxBalance, charged: 0 });
  } catch (error) {
    console.error("❌ Deduct BrainFeed Credit (retired) Error:", error);
    res.status(500).json({ success: false, error: "Could not read your balance." });
  }
});

// ======================================================================
// 💾 SAVING A BRAINFEED SESSION
// The browser sends the questions of the session and the chosen options; the
// database function save_brainfeed_session (31 Dec 2026) does the rest in one
// step: it counts the right answers against question_pool, stores the session
// and adds every answer to the student's totals exactly once, however often a
// session is saved (app put aside, "Save and Exit", finished later). Counts
// sent by the browser (attempted, correct, isCompleted) are not used.
// Only sessions the student has paid for are accepted (neux_reservations).
// → { summary } | { status, error }
// ======================================================================
const MAX_SESSION_QUESTIONS = 1000; // a session with many "Load More" batches

async function saveSession(studentId, body) {
  const { sessionUUID, questionIds, answers, exam, subjectSection, subject } = body;
  if (!UUID_RE.test(String(sessionUUID || ''))) return { status: 400, error: "sessionUUID is required." };
  if (!Array.isArray(questionIds) || !Array.isArray(answers) || questionIds.length > MAX_SESSION_QUESTIONS
    || !questionIds.every(id => UUID_RE.test(String(id)))) {
    return { status: 400, error: "questionIds and answers arrays are required." };
  }
  const chosen = questionIds.map((_, i) => (Number.isInteger(answers[i]) && answers[i] >= 0 && answers[i] < 10 ? answers[i] : null));
  if (chosen.every(option => option === null)) return { status: 400, error: "Nothing was attempted in this session." };

  const { data, error } = await supabase.rpc('save_brainfeed_session', {
    p_user: studentId,
    p_session: sessionUUID,
    p_question_ids: questionIds,
    p_answers: chosen,
    p_label: buildBrainfeedSessionLabel(exam, subjectSection, subject).slice(0, 200)
  });
  if (error) {
    if (/NO_SESSION|TOO_MANY_QUESTIONS/.test(error.message)) return { status: 409, error: "This session could not be recognised." };
    throw error;
  }
  if (!data) return { status: 409, error: "The questions of this session are not available any more." };
  return { summary: data };
}

router.post('/api/brainfeed/complete-session', requireAuth, async (req, res) => {
  try {
    const result = await saveSession(req.verifiedUserId, req.body || {});
    if (result.error) return res.status(result.status).json({ success: false, error: result.error });
    // metricsSummary: attempted, correct, sessionAccuracy, beforeAccuracy (before
    // this session), newAccuracy and newTotalQuestions (the lifetime totals, which
    // the frontend puts into its shared user data).
    res.json({ success: true, sessionId: req.body.sessionUUID, metricsSummary: result.summary });
  } catch (error) {
    console.error("❌ Complete BrainFeed Session Error:", error);
    res.status(500).json({ success: false, error: "Your session could not be saved right now." });
  }
});

// ======================================================================
// 🎯 ROUTE: BEST-EFFORT SESSION SAVE VIA sendBeacon
// navigator.sendBeacon() cannot set custom headers (no Authorization
// header), so this route accepts the Supabase access token inside the
// JSON body instead and verifies it manually — same underlying check
// requireAuth does (supabase.auth.getUser(token)), just not as middleware.
// This exists purely so a tab close / app backgrounding mid-session can
// fire a save that actually has a chance of completing before the page
// is torn down (sendBeacon is designed to survive that, unlike fetch).
// ======================================================================
router.post('/api/brainfeed/beacon-save', async (req, res) => {
  try {
    const { accessToken, ...session } = req.body || {};
    if (!accessToken) {
      return res.status(401).json({ success: false, error: "Missing access token." });
    }
    const { data: authData, error: authErr } = await supabase.auth.getUser(accessToken);
    if (authErr || !authData?.user) {
      return res.status(401).json({ success: false, error: "Invalid or expired session." });
    }

    const result = await saveSession(authData.user.id, session);
    if (result.error) return res.status(result.status).json({ success: false, error: result.error });
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Beacon Save Error:", error);
    // sendBeacon doesn't read the response anyway, but keep this consistent.
    res.status(500).json({ success: false, error: "Beacon save failed." });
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
