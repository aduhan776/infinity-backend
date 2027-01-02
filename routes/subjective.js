import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { cleanAnswers, cleanFiles, findAttempt, isAttemptIdFor, isSameAnswer, loadEvaluations, maxMarksOf } from '../services/attempts.js';
import { loadPaper } from '../services/papers.js';
import { SUBJECTIVE_BATCH_SIZE, evaluateAnswers } from '../services/subjectiveEvaluator.js';

const router = Router();

// ======================================================================
// ✍️ CHECK WRITTEN ANSWERS (31 Dec 2026)
// POST /api/tests/evaluate-subjective
//   { attemptId, testId, items: [{ index, answer, files: [{ path, type }] }] }
// Called before /api/tests/submit, at most 10 questions per call.
// Question text and maximum marks come from the paper, never from the browser.
// The marks are stored in subjective_evaluations and are not sent back: the
// student sees them with the result, after the attempt is saved. An answer
// that is already checked is not sent to Gemini a second time, so submitting
// again after a failure costs nothing.
// ======================================================================
const attemptsBeingChecked = new Set();

// Every check costs money (Gemini). The day changes at midnight in India.
// Counted in the database (table written_checks), so a restart does not reset it.
const WRITTEN_CHECKS_PER_DAY = 200;

// count < 0 gives back. → what is left after this, or null when it is not enough.
async function takeChecks(studentId, count) {
  const { data, error } = await supabase.rpc('take_written_checks', { p_user: studentId, p_count: count, p_limit: WRITTEN_CHECKS_PER_DAY });
  if (error) throw error;
  return data;
}

router.post('/api/tests/evaluate-subjective', requireAuth, createPerMinuteRateLimit('evaluate-answers', 30), async (req, res) => {
  const studentId = req.verifiedUserId;
  const { attemptId, testId, items } = req.body || {};
  if (!isAttemptIdFor(attemptId, testId) || !Array.isArray(items) || !items.length || items.length > SUBJECTIVE_BATCH_SIZE) {
    return res.status(400).json({ success: false, error: "Invalid request." });
  }

  const lock = `${studentId}:${attemptId}`;
  if (attemptsBeingChecked.has(lock)) {
    return res.status(409).json({ success: false, error: "Your answers are already being checked. Please wait a moment." });
  }
  attemptsBeingChecked.add(lock);
  let takenChecks = null; // answers still in here got no marks
  try {
    if (await findAttempt(attemptId)) return res.json({ success: true, alreadySubmitted: true });
    const paper = await loadPaper(testId, studentId);
    if (!paper) return res.status(404).json({ success: false, error: "This test is not available any more." });

    const stored = await loadEvaluations(studentId, attemptId);
    const todo = new Map();
    for (const item of items) {
      const question = Number.isInteger(item?.index) ? paper.questions[item.index] : null;
      if (question?.type !== 'Subjective') return res.status(400).json({ success: false, error: "Invalid request." });
      const answer = cleanAnswers([question], { 0: item.answer })[0] || '';
      const files = cleanFiles(item.files, studentId);
      if (!answer && !files.length) continue;
      if (isSameAnswer(stored.get(item.index), answer, files)) continue;
      todo.set(item.index, { index: item.index, question: question.question, maxMarks: maxMarksOf(question), answer, files });
    }

    if (todo.size) {
      if (await takeChecks(studentId, todo.size) === null) {
        return res.status(429).json({ success: false, limit: true, error: `Only ${WRITTEN_CHECKS_PER_DAY} written answers can be checked in one day, and your limit for today is reached. Pause this test with "Save for later" and submit it tomorrow. Photos are not saved with a paused test, so you will have to upload them again.` });
      }
      takenChecks = todo;
      console.log(`✍️ Checking ${todo.size} written answers: ${attemptId}`);
      const save = async (results) => {
        const rows = [...results].map(([index, result]) => ({
          user_id: studentId, attempt_id: attemptId, question_index: index,
          answer: todo.get(index).answer, files: todo.get(index).files,
          score: result.score, ai_evaluation: result.ai_evaluation, created_at: new Date().toISOString()
        }));
        if (!rows.length) return;
        const { error } = await supabase.from('subjective_evaluations').upsert(rows, { onConflict: 'user_id,attempt_id,question_index' });
        if (error) throw error;
        rows.forEach(row => todo.delete(row.question_index));
      };
      await save(await evaluateAnswers({ title: paper.title, items: [...todo.values()] }));
      if (todo.size) await save(await evaluateAnswers({ title: paper.title, items: [...todo.values()] })); // Gemini left some out
      if (todo.size) throw new Error(`${todo.size} answers came back without marks.`);
    }
    res.json({ success: true });
  } catch (error) {
    console.error("❌ Written answers could not be checked:", error);
    if (takenChecks?.size) await takeChecks(studentId, -takenChecks.size).catch(err => console.error("❌ Checks not given back:", err.message));
    res.status(503).json({ success: false, error: "Your written answers could not be checked right now. Please submit again in a moment." });
  } finally {
    attemptsBeingChecked.delete(lock);
  }
});

export default router;
