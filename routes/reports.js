import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { paperQuestions } from '../services/papers.js';
import { MAX_NOTE_CHARS, REPORT_PLACES, REPORT_REASONS } from '../services/questionReports.js';
import { UUID_RE } from '../services/textUtils.js';

// ======================================================================
// 🚩 "REPORT THIS QUESTION" — student side (28 Dec 2026)
// ----------------------------------------------------------------------
//   POST /api/question-reports       report one question
//   GET  /api/question-reports/mine  the questions this student has reported
//                                    (so the flag still says "Reported"
//                                    after a reload or on another device)
//
// One row per student per question in `question_reports`. Nothing happens to
// the question by itself, however many reports it has: an admin decides on
// the Pool Import page, "Reported" tab (routes/adminPool.js).
//
// A question is named by its key: the pool id for BrainFeed / AI Labs
// questions, "<test id>#<question number>" for a Test Series paper. The
// frontend builds the same key (src/utils/questionReports.js).
// ======================================================================

const router = Router();
const reportRate = createPerMinuteRateLimit('question-report', 10);

// Finds what is being reported. Returns the columns that name it, or null.
async function findTarget({ questionId, testId, questionNo }) {
  if (UUID_RE.test(String(questionId ?? ''))) {
    const { data, error } = await supabase.from('question_pool').select('id').eq('id', questionId).maybeSingle();
    if (error) throw error;
    if (data) return { question_id: data.id };
  }

  const no = Number(questionNo);
  if (typeof testId !== 'string' || !testId || !Number.isInteger(no) || no < 1) return null;
  const { data: test, error } = await supabase
    .from('mock_tests')
    .select('id, questions_list, sections')
    .eq('id', testId)
    .maybeSingle();
  if (error) throw error;
  const question = test ? paperQuestions(test)[no - 1] : null;
  if (!question || String(question.id) !== String(questionId)) return null;
  return { test_id: test.id, test_question_no: no };
}

// body: { questionId, reason, note?, from, testId?, questionNo? }
//   testId + questionNo (1 = first question of the paper) are needed for
//   Test Series questions; pool questions are found by questionId alone.
router.post('/api/question-reports', requireAuth, reportRate, async (req, res) => {
  try {
    const { questionId, testId, questionNo, reason, note, from } = req.body || {};
    if (!REPORT_REASONS.includes(reason)) return res.status(400).json({ success: false, error: 'Please choose what is wrong.' });
    if (!REPORT_PLACES.includes(from)) return res.status(400).json({ success: false, error: 'Unknown page.' });
    // Control characters and half emojis would make the database refuse the row.
    const cleanNote = [...String(note ?? '').replace(/[\u0000-\u0008\u000B-\u001F\uD800-\uDFFF]/gu, '')]
      .slice(0, MAX_NOTE_CHARS).join('').trim();
    if (reason === 'other' && !cleanNote) return res.status(400).json({ success: false, error: 'Please write what is wrong.' });

    const target = await findTarget({ questionId, testId, questionNo });
    if (!target) return res.status(404).json({ success: false, error: 'This question could not be found, so it cannot be reported.' });

    const { error } = await supabase.from('question_reports').insert({
      user_id: req.verifiedUserId,
      ...target,
      reason,
      note: cleanNote || null,
      reported_from: from
    });
    // 23505 = this student has already reported this question.
    if (error && error.code !== '23505') throw error;
    if (!error) console.log(`🚩 Question reported: ${target.question_id || `${target.test_id}#${target.test_question_no}`} (${reason}, ${from})`);
    res.json({ success: true, alreadyReported: !!error });
  } catch (error) {
    console.error("❌ Question report error:", error);
    res.status(500).json({ success: false, error: "Your report could not be sent. Please try again." });
  }
});

router.get('/api/question-reports/mine', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('question_reports')
      .select('question_key')
      .eq('user_id', req.verifiedUserId)
      .order('id', { ascending: false })
      .limit(1000);
    if (error) throw error;
    res.json({ success: true, keys: (data || []).map(r => r.question_key) });
  } catch (error) {
    console.error("❌ My question reports error:", error);
    res.status(500).json({ success: false, error: "Could not load your reports." });
  }
});

export default router;
