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
export function buildBrainfeedSessionLabel(exam, subjectSection, subject) {
  return [exam, subjectSection, subject].filter(Boolean).length > 0
    ? `${exam || 'BrainFeed'} — ${subjectSection || ''}${subject ? ': ' + subject : ''}`.trim()
    : 'BrainFeed Session';
}

// Charging now happens on the server when a session is ordered
// (routes/orders.js). This retired route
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
  if (!chosen.includes(null)) await clearUnfinished(studentId, sessionUUID); // every question answered
  return { summary: data };
}

// ======================================================================
// ▶️ THE SESSION TO GO ON WITH ("Resume your session?")
// brainfeed_sessions.resume_at marks the one session a student has open. It is
// set when a session is opened, so the student can go on with it on any
// device, and cleared when every question is answered or on "Start Fresh".
// ======================================================================
async function clearUnfinished(studentId, sessionId = null) {
  let query = supabase.from('brainfeed_sessions').update({ resume_at: null }).eq('user_id', studentId).not('resume_at', 'is', null);
  if (sessionId) query = query.eq('id', sessionId);
  const { error } = await query;
  if (error) throw error;
}

async function markUnfinished(studentId, sessionId) {
  const table = () => supabase.from('brainfeed_sessions');
  const results = await Promise.all([
    table().update({ resume_at: new Date().toISOString() }).eq('id', sessionId).eq('user_id', studentId),
    table().update({ resume_at: null }).eq('user_id', studentId).neq('id', sessionId).not('resume_at', 'is', null)
  ]);
  const failed = results.find(result => result.error);
  if (failed) throw failed.error;
}

// What a session was ordered with (labels, exam and topic); gone after 30 days.
const orderOf = (studentId, sessionId) => supabase.from('paper_orders').select('request').eq('user_id', studentId).eq('feature', 'brainfeed')
  .eq('request->>session', sessionId).order('created_at').limit(1).maybeSingle();

// → { session: { id, exam, subjectSection, subject, total, answered } | null }
router.get('/api/brainfeed/unfinished', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('brainfeed_sessions').select('id, question_ids, answers, session_label')
      .eq('user_id', req.verifiedUserId).not('resume_at', 'is', null).order('resume_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    const answered = (data?.answers || []).filter(a => a !== null).length;
    if (!data || answered >= data.question_ids.length) return res.json({ success: true, session: null });
    const { data: order } = await orderOf(req.verifiedUserId, data.id); // only the labels: not worth an error
    const { exam, subjectSection, subject } = order?.request.client || {};
    res.json({
      success: true,
      session: { id: data.id, exam: exam || '', subjectSection: subjectSection || '', subject: subject || data.session_label || '', total: data.question_ids.length, answered }
    });
  } catch (error) {
    console.error("❌ Unfinished Session Error:", error);
    res.status(500).json({ success: false, error: "Could not look for an unfinished session." });
  }
});

router.post('/api/brainfeed/unfinished/dismiss', requireAuth, async (req, res) => {
  try {
    await clearUnfinished(req.verifiedUserId);
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Dismiss Session Error:", error);
    res.status(500).json({ success: false, error: "Could not do this right now." });
  }
});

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
// session to revise, via /api/brainfeed/questions-by-ids.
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
      sessionLabel: s.session_label || 'BrainFeed Session',
      // Built by the server and not answered yet: it waits for the student.
      isWaiting: !(s.answers || []).some(a => a !== null)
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

// The question rows of a session, with "saved" for the ones in the student's
// Library, so the "Saved" badge is right. Best-effort: a failure there only
// costs the badge, never the questions themselves.
async function loadSessionQuestions(studentId, ids) {
  const { data: poolRows, error: poolErr } = await supabase
    .from('question_pool')
    .select('*')
    .in('id', ids);
  if (poolErr) throw poolErr;

  let savedIds = new Set();
  const { data: savedRows, error: savedErr } = await supabase
    .from('attempts_ledger')
    .select('question_id')
    .eq('student_id', studentId)
    .eq('saved', true)
    .in('question_id', ids);
  if (savedErr) console.warn("⚠️ BrainFeed saved-flag lookup failed:", savedErr.message);
  else savedIds = new Set((savedRows || []).map(r => String(r.question_id)));

  return (poolRows || []).map(q => ({ ...q, saved: savedIds.has(String(q.id)) }));
}

// ======================================================================
// 🎯 ROUTE: ONE SESSION TO PRACTISE — GET /api/brainfeed/sessions/:id
// Opens a session the server has built (or continues it after "Load More"):
// questions in order, the answers given so far, and what it was ordered with
// (labels and topic, needed for "Load More"; gone after 30 days). It becomes the
// session to go on with, see above.
// ======================================================================
router.get('/api/brainfeed/sessions/:id', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId;
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, error: "Session id is required." });
    const [sessionRes, orderRes] = await Promise.all([
      supabase.from('brainfeed_sessions').select('id, question_ids, answers, session_label').eq('id', id).eq('user_id', studentId).maybeSingle(),
      orderOf(studentId, id)
    ]);
    if (sessionRes.error) throw sessionRes.error;
    if (orderRes.error) throw orderRes.error;
    const session = sessionRes.data;
    if (!session) return res.status(404).json({ success: false, error: "This session was not found in your account." });

    const byId = new Map((await loadSessionQuestions(studentId, session.question_ids)).map(q => [String(q.id), q]));
    const questions = [];
    const answers = [];
    session.question_ids.forEach((qid, i) => {
      const q = byId.get(String(qid));
      if (!q) return; // deleted from the pool in the meantime
      questions.push({ id: q.id, question: q.question_text, image: q.question_image, options: q.options, correctOptionIndex: q.correct_option_index, explanation: q.explanation, saved: q.saved });
      answers.push(session.answers[i] ?? null);
    });
    if (!questions.length) return res.status(404).json({ success: false, error: "The questions of this session are not available any more." });
    if (answers.includes(null)) await markUnfinished(studentId, id);
    res.json({
      success: true,
      session: { id: session.id, label: session.session_label, questions, answers, ...(orderRes.data?.request.client || {}) }
    });
  } catch (error) {
    console.error("❌ BrainFeed Session Fetch Error:", error);
    res.status(500).json({ success: false, error: "This session could not be opened right now. Please try again." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): BRAINFEED QUESTIONS-BY-IDS (for Revise Previous Sessions)
// Answers only come with the student's own saved session, checked below.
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

    const questions = await loadSessionQuestions(studentId, safeIds);
    res.json({ success: true, questions });

  } catch (error) {
    console.error("❌ BrainFeed Questions-By-Ids Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch question content." });
  }
});

export default router;
