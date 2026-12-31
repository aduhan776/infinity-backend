import { Router } from 'express';
import { GEMINI_MODEL, geminiFallbackFor, genAI } from '../lib/gemini.js';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { cleanAnswers, cleanFiles, findAttempt, isAttemptIdFor, isSameAnswer, loadEvaluations, maxMarksOf } from '../services/attempts.js';
import { loadPaper } from '../services/papers.js';
import { SUBJECTIVE_BATCH_SIZE, evaluateAnswers } from '../services/subjectiveEvaluator.js';
import { UUID_RE } from '../services/textUtils.js';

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
    res.status(503).json({ success: false, error: "Your written answers could not be checked right now. Please submit again in a moment." });
  } finally {
    attemptsBeingChecked.delete(lock);
  }
});

// ⬇️ OLD ROUTE, only for pages still open from before 31 Dec 2026. Goes with the lock.

const rateLimitEvaluateSubjective = createPerMinuteRateLimit('evaluate-subjective', 10);

// 🔒 IDEMPOTENCY LOCK for evaluate-subjective (prevents duplicate-submit
// spam — e.g. a double-tapped Submit button, or a network retry — from
// triggering a second Gemini evaluation for the SAME attempt while the
// first one is still being processed). Keyed on attemptId, since a whole
// batch of subjective questions for one submit shares one attemptId.
const processingAttempts = new Set();
// ======================================================================
// 📝 ROUTE 2: MULTIMODAL SUBJECTIVE EVALUATION GATEWAY — BATCH MODE
// Accepts an ARRAY of subjective questions for one attempt and evaluates
// ALL of them in a SINGLE Gemini call, instead of one call per question.
// This matters because a submit with N Subjective questions used to fire
// N sequential Gemini calls — expensive, slow, and hard to rate-limit
// sanely (a burst of legitimate calls looks identical to abuse). Batching
// collapses that to 1 call per chunk (max 10 questions per chunk — see
// BATCH_SIZE_LIMIT below; the frontend chunks larger sets the same way
// AiTests.jsx already chunks build-test into groups of 15).
//
// Images: rather than sending base64 inline (which bloats the request and
// gains nothing extra from Gemini, since cost is token-based either way),
// each image is referenced via a short-lived signed URL from the private
// 'subjective-uploads' Storage bucket, passed to Gemini as a fileData
// part with a fileUri. Gemini fetches it directly — no base64 needed.
//
// Idempotency: the whole attempt is locked by attemptId while processing,
// so a double-submit or network retry can't trigger a second (paid-for)
// Gemini evaluation for work that's already in flight.
// ======================================================================
const BATCH_SIZE_LIMIT = 10;

router.post('/api/evaluate-subjective', requireAuth, rateLimitEvaluateSubjective, async (req, res) => {
  const studentId = req.verifiedUserId; // ✅ server-verified
  const { attemptId, testTitle, questions } = req.body;

  if (!attemptId) {
    return res.status(400).json({ success: false, error: "attemptId is required." });
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ success: false, error: "questions must be a non-empty array." });
  }
  if (questions.length > BATCH_SIZE_LIMIT) {
    return res.status(400).json({ success: false, error: `Max ${BATCH_SIZE_LIMIT} questions per batch — please chunk larger sets.` });
  }

  // 🔒 Idempotency lock — reject if this exact attempt is already being evaluated.
  if (processingAttempts.has(attemptId)) {
    return res.status(409).json({ success: false, error: "This attempt is already being evaluated — please wait." });
  }
  processingAttempts.add(attemptId);

  try {
    // Model is chosen per attempt so a busy main model can fall back.
    let evaluationModelName = GEMINI_MODEL;

    const computedTestTitle = testTitle || "Descriptive Assessment Challenge";

    // For each question, resolve any uploaded image's storage path into a
    // short-lived signed URL (bucket is private — Gemini needs a URL it
    // can actually fetch, not the bare path). Ownership isn't re-checked
    // here since these paths were written under this same student's own
    // {user_id}/... prefix at upload time moments earlier in this same
    // submit flow.
    const questionsWithSignedUrls = await Promise.all(questions.map(async (q) => {
      let signedImageUrls = [];
      if (Array.isArray(q.uploadedFiles)) {
        const results = await Promise.all(q.uploadedFiles.map(async (file) => {
          if (!file.path) return null;
          try {
            const { data, error } = await supabase.storage
              .from('subjective-uploads')
              .createSignedUrl(file.path, 60 * 5); // 5 minutes — plenty for immediate evaluation
            if (error || !data?.signedUrl) return null;
            return { url: data.signedUrl, mimeType: file.type || 'image/jpeg' };
          } catch {
            return null;
          }
        }));
        signedImageUrls = results.filter(Boolean);
      }
      return { ...q, signedImageUrls };
    }));

    const parsedQuestionsBlock = questionsWithSignedUrls.map((q, idx) => `
      --- Question ${idx + 1} (questionId: "${q.questionId}") ---
      Question Statement: "${q.question}"
      Maximum Marks: ${parseFloat(q.maxMarks) || 10.0}
      Student Text Answer: "${q.userAnswer || "None provided"}"
      ${q.signedImageUrls.length > 0 ? `(A handwritten answer image for this question follows below, in the same order.)` : `(No image provided for this question — evaluate from text answer alone.)`}
    `).join('\n');

    const batchEvaluationPrompt = `
      You are an elite, highly critical senior examiner executing rigorous assessments for Project Infinity.
      Test Context: "${computedTestTitle}"

      Below are ${questionsWithSignedUrls.length} separate subjective questions from the SAME test attempt.
      Evaluate EACH ONE independently — do not let one question's content influence another's score.

      [EVALUATION RULES]
      1. DYNAMIC CONTEXT ADAPTATION: adapt grading severity to the exam level implied by the test title:
         - Civil Services (UPSC, State PSC): multi-dimensional analysis, administrative alignment, logical flow.
         - Secondary School Boards (CBSE/ICSE): exact textual definitions, key terms, textbook compliance.
         - Other exams (SSC, Banking, Technical): factual accuracy, structure, to-the-point answers.
      2. EXTREME STRICTNESS: do not award marks casually. Deduct for poor structuring, vague concepts, missing references.
      3. SCALE-PROPORTIONAL SCORING: score_given must scale precisely between 0 and each question's own max marks.
      4. STRICT WORD LIMITS (critical — batch responses must stay compact):
         - "student_points": MAXIMUM 2 bullet points, each 15-20 words max.
         - "scope_of_improvement": ONE sentence, 40-50 words max.
         - Do not exceed these limits under any circumstance, even for a poor or blank answer.

      [QUESTIONS]
      ${parsedQuestionsBlock}

      [OUTPUT SCHEMA — RETURN EXACTLY THIS STRUCTURE, ONE ENTRY PER QUESTION, SAME ORDER]
      {
        "evaluations": [
          {
            "questionId": "<the exact questionId string given above>",
            "score_given": 0.0,
            "ai_evaluation": {
              "student_points": ["point 1 (max 20 words)", "point 2 (max 20 words)"],
              "scope_of_improvement": "max 50 words"
            }
          }
        ]
      }
    `;

    const generativePayloadParts = [batchEvaluationPrompt];
    for (const q of questionsWithSignedUrls) {
      for (const img of q.signedImageUrls) {
        generativePayloadParts.push({
          fileData: { fileUri: img.url, mimeType: img.mimeType }
        });
      }
    }

    let retries = 3;
    let evaluationResultText = "";

    while (retries > 0) {
      try {
        console.log(`🔍 Batch-evaluating ${questionsWithSignedUrls.length} subjective questions for attempt ${attemptId}...`);
        const evaluationModel = genAI.getGenerativeModel({
          model: evaluationModelName,
          generationConfig: { responseMimeType: "application/json" }
        });
        const result = await evaluationModel.generateContent(generativePayloadParts);
        const finalResponse = await result.response;
        evaluationResultText = finalResponse.text();
        break;
      } catch (err) {
        retries--;
        console.warn(`⚠️ Batch subjective evaluator hit an error (${evaluationModelName}). Retrying...`);
        if (retries === 0) throw err;
        const fallback = geminiFallbackFor(evaluationModelName, err);
        if (fallback) {
          console.warn(`🔁 subjective evaluation: ${evaluationModelName} busy — switching to ${fallback}`);
          evaluationModelName = fallback;
        }
        await new Promise(resolve => setTimeout(resolve, fallback ? 500 : 2000));
      }
    }

    const startBrace = evaluationResultText.indexOf('{');
    const endBrace = evaluationResultText.lastIndexOf('}');
    if (startBrace === -1 || endBrace === -1) throw new Error("Evaluation engine failed to output a reliable structured response.");

    const finalPayload = JSON.parse(evaluationResultText.substring(startBrace, endBrace + 1));
    const rawEvaluations = Array.isArray(finalPayload.evaluations) ? finalPayload.evaluations : [];

    // Map back onto the ORIGINAL question list by questionId, so a missing
    // or malformed entry for one question doesn't break the whole batch —
    // it just falls back to a 0-score placeholder for that one question.
    const evaluationsById = new Map(rawEvaluations.map(e => [String(e.questionId), e]));

    const finalResults = questionsWithSignedUrls.map((q) => {
      const evalEntry = evaluationsById.get(String(q.questionId));
      const maxMarks = parseFloat(q.maxMarks) || 10.0;
      let scoreGiven = parseFloat(evalEntry?.score_given);
      if (isNaN(scoreGiven)) scoreGiven = 0.0;
      scoreGiven = Math.min(maxMarks, Math.max(0.0, scoreGiven));

      return {
        questionId: q.questionId,
        score_given: scoreGiven,
        ai_evaluation: {
          student_points: evalEntry?.ai_evaluation?.student_points || ["Points evaluated contextually."],
          scope_of_improvement: evalEntry?.ai_evaluation?.scope_of_improvement || "Refine structure and completeness."
        }
      };
    });

    // 🎯 POOL LEDGER UPDATE — best-effort, one call, non-blocking.
    // record_attempts ignores ids that are not in question_pool.
    try {
      const passThreshold = 0.3;
      const ledgerRows = finalResults
        .filter(r => UUID_RE.test(String(r.questionId)))
        .map(r => {
          const originalQ = questionsWithSignedUrls.find(q => q.questionId === r.questionId);
          const maxMarks = parseFloat(originalQ?.maxMarks) || 10.0;
          return { question_id: r.questionId, is_correct: maxMarks > 0 ? (r.score_given / maxMarks) >= passThreshold : false };
        });
      if (ledgerRows.length) {
        const { error: ledgerErr } = await supabase.rpc('record_attempts', { p_student: studentId, p_rows: ledgerRows });
        if (ledgerErr) console.error("⚠️ Subjective ledger update failed (non-blocking):", ledgerErr);
      }
    } catch (ledgerErr) {
      console.error("⚠️ Subjective ledger update failed (non-blocking):", ledgerErr);
    }

    console.log(`✅ Batch evaluation complete for attempt ${attemptId}: ${finalResults.length} questions scored.`);
    res.json({ success: true, evaluations: finalResults });

  } catch (error) {
    console.error("❌ Batch Subjective Evaluator Error:", error);
    res.status(500).json({
      success: false,
      error: error.message || "An error occurred during batch subjective evaluation."
    });
  } finally {
    processingAttempts.delete(attemptId);
  }
});

export default router;
