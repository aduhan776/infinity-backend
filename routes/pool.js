import { Router } from 'express';
import { isGeminiBusyError } from '../lib/gemini.js';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { cleanAiText } from '../services/examPatterns.js';
import { generateAndSave } from '../services/pool/generator.js';
import { aiPickChapters, chapterOption, exactOptions, similarTagOptions } from '../services/pool/matchTopic.js';
import { SUBJECT_SYNONYM_LIST, gaSubjects, getPoolMeta, normAlias, shuffleInPlace, subjectsForSynonym } from '../services/pool/meta.js';
import { BRAINFEED_QUESTIONS_PER_SESSION, NEUX_PER_BRAINFEED_SESSION, NEUX_PER_OBJECTIVE_QUESTION, NEUX_PER_SUBJECTIVE_QUESTION, claimReservation, markReservationFailed, refundReservation, reserveNeux, settleReservation } from '../services/neux.js';
import { buildMockScope, buildPracticeScope, levelsForExamPattern } from '../services/pool/planner.js';
import { serveQuestions } from '../services/pool/serving.js';
import { UUID_RE } from '../services/textUtils.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE 4 (NEW): SUBMIT AN ATTEMPT
// Upserts into attempts_ledger keyed on (student_id, question_id) —
// same row gets updated on retry, never duplicated, thanks to the
// unique constraint on the table. Only place correct_option_index /
// explanation get sent back to the frontend is AFTER this call.
// ======================================================================
router.post('/api/pool/submit-attempt', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { questionId, selectedOptionIndex } = req.body;

    if (!questionId) {
      return res.status(400).json({ success: false, error: "questionId missing." });
    }

    const { data: questionRow, error: qErr } = await supabase
      .from('question_pool')
      .select('*')
      .eq('id', questionId)
      .single();

    if (qErr || !questionRow) {
      return res.status(404).json({ success: false, error: "Question not found in pool." });
    }

    // Subjective questions are graded via /api/evaluate-subjective separately —
    // this route only handles Objective correctness right now.
    const isCorrect = questionRow.type === 'Objective'
      ? parseInt(selectedOptionIndex) === questionRow.correct_option_index
      : false;

    // record_attempts: insert-or-update the ledger row (never touches the
    // 'saved' column), bump times_attempted, and on the first attempt only
    // update the question's global attempt_users / correct_count.
    const { error: upsertErr } = await supabase.rpc('record_attempts', {
      p_student: studentId,
      p_rows: [{ question_id: questionId, is_correct: isCorrect }]
    });

    if (upsertErr) throw upsertErr;

    res.json({
      success: true,
      is_correct: isCorrect,
      correct_option_index: questionRow.correct_option_index,
      explanation: questionRow.explanation
    });

  } catch (error) {
    console.error("❌ Submit Attempt Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit attempt." });
  }
});

// ======================================================================
// 🎯 ROUTE 5 (NEW): TOGGLE SAVE
// Save is only allowed on a question that's already been attempted
// (product decision) — so this just updates the existing ledger row,
// it never creates one.
// ======================================================================
router.post('/api/pool/toggle-save', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { questionId, saved } = req.body;

    if (!questionId || typeof saved !== 'boolean') {
      return res.status(400).json({ success: false, error: "questionId and saved (boolean) are required." });
    }

    const { data, error } = await supabase
      .from('attempts_ledger')
      .update({ saved })
      .eq('student_id', studentId)
      .eq('question_id', questionId)
      .select()
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, error: "No attempt found for this question — it must be attempted before it can be saved." });
    }

    res.json({ success: true, saved: data.saved });

  } catch (error) {
    console.error("❌ Toggle Save Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to toggle save state." });
  }
});

// ======================================================================
// 🎯 ROUTE 7 (NEW): GET SAVED QUESTIONS
// Powers Library.jsx (full saved-question details) and Statistics.jsx
// (saved-question count). Joins attempts_ledger -> question_pool so the
// full question text/options/explanation come back in one call — safe to
// show full answer data here since these are ALWAYS post-attempt saves.
// ======================================================================
router.get('/api/pool/saved-questions', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified

    const { data, error } = await supabase
      .from('attempts_ledger')
      .select('question_id, is_correct, attempted_at, question_pool(question_text, options, correct_option_index, explanation, target_exam, subject, topic, type)')
      .eq('student_id', studentId)
      .eq('saved', true)
      .order('attempted_at', { ascending: false });

    if (error) throw error;

    const savedQuestions = (data || [])
      .filter(row => row.question_pool) // guard against a question that was deleted from the pool after being saved
      .map(row => ({
        id: row.question_id,
        question: row.question_pool.question_text,
        options: row.question_pool.options,
        correctOptionIndex: row.question_pool.correct_option_index,
        explanation: row.question_pool.explanation,
        exam: row.question_pool.target_exam,
        subject: row.question_pool.subject,
        topic: row.question_pool.topic,
        type: row.question_pool.type,
        wasCorrect: row.is_correct,
        savedAt: row.attempted_at
      }));

    res.json({ success: true, savedQuestions, count: savedQuestions.length });

  } catch (error) {
    console.error("❌ Saved Questions Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch saved questions." });
  }
});

// ======================================================================
// 🎯 ROUTE (NEW): FETCH question_pool ROWS BY ID — for AnalysisPortal
// AnalysisPortal reconstructs a completed AI Labs attempt's full question
// content (text/options/correct answer/explanation) from the question_ids
// array already stored in test_sessions. It used to do this via a direct
// frontend Supabase client query — but question_pool has RLS enabled with
// ZERO policies defined, so that direct client query always silently
// returned zero rows (this is the same lockdown pattern already applied
// deliberately to mock_tests for regular students). This route does the
// same lookup server-side using the service-role key, which bypasses RLS,
// matching the same cloud-based pattern already used by /api/tests/load.
// Ownership check: only returns pool rows for question_ids the student
// actually owns via a completed test_sessions row (prevents an authenticated
// user from fetching arbitrary pool content by guessing/enumerating ids).
// ======================================================================
router.post('/api/pool/questions-by-ids', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { attemptId, questionIds } = req.body;

    if (!attemptId || !Array.isArray(questionIds) || questionIds.length === 0) {
      return res.status(400).json({ success: false, error: "attemptId and a non-empty questionIds array are required." });
    }

    // Ownership check — this attempt must belong to the verified student.
    const { data: sessionRow, error: sessionErr } = await supabase
      .from('test_sessions')
      .select('id, user_id, question_ids')
      .eq('id', attemptId)
      .eq('user_id', studentId)
      .single();

    if (sessionErr || !sessionRow) {
      return res.status(403).json({ success: false, error: "This attempt does not belong to you, or could not be found." });
    }

    // Only ever fetch ids that are actually part of this owned attempt —
    // never trust the questionIds array from the client body blindly.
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

    res.json({ success: true, questions: poolRows || [] });

  } catch (error) {
    console.error("❌ Questions-By-Ids Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch question content." });
  }
});

// ======================================================================
// 🎯 ROUTE 8 (NEW): GRADE A TEST — "Secure Test Delivery"
// TestPortal sends back {questionId, selectedOptionIndex, marks, neg} for
// every attempted Objective question — NEVER the answer itself, since it
// was never sent to the browser to begin with. This route resolves the
// real answer server-side:
//   1. Try question_pool first (covers ALL AI Labs questions — fresh or
//      published to mock_tests, since their id is always a real pool UUID).
//   2. Fall back to the mock_tests row's embedded questions_list (covers
//      Custom Builder-authored questions, which never touch the pool by
//      design — admin owns those answers directly).
// Also logs pool ledger entries for anything resolved via the pool.
// ======================================================================
router.post('/api/pool/grade-test', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { testId, answers } = req.body;

    if (!Array.isArray(answers) || answers.length === 0) {
      return res.json({ success: true, results: [], totalScore: 0, correctCount: 0, incorrectCount: 0 });
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const candidatePoolIds = answers.map(a => a.questionId).filter(id => uuidRegex.test(String(id)));

    // STEP 1: Resolve as many as possible from question_pool.
    let poolAnswerMap = {};
    if (candidatePoolIds.length > 0) {
      const { data: poolRows, error: poolErr } = await supabase
        .from('question_pool')
        .select('id, correct_option_index, explanation')
        .in('id', candidatePoolIds);
      if (poolErr) throw poolErr;
      (poolRows || []).forEach(row => {
        poolAnswerMap[row.id] = { correctOptionIndex: row.correct_option_index, explanation: row.explanation };
      });
    }

    // STEP 2: Anything not resolved via the pool falls back to the
    // mock_tests row's own embedded question content (Custom Builder path).
    // Checks BOTH shapes — flat questions_list (non-sectional) and
    // sections[].questions (sectional tests).
    const unresolvedIds = answers.map(a => String(a.questionId)).filter(id => !poolAnswerMap[id]);
    let mockTestsAnswerMap = {};
    if (unresolvedIds.length > 0 && testId) {
      const { data: mockRow, error: mockErr } = await supabase
        .from('mock_tests')
        .select('questions_list, sections')
        .eq('id', testId)
        .maybeSingle();

      if (!mockErr && mockRow) {
        const registerQuestion = (q) => {
          if (unresolvedIds.includes(String(q.id))) {
            const correctVal = q.correct !== undefined ? q.correct : q.correctOptionIndex;
            mockTestsAnswerMap[String(q.id)] = { correctOptionIndex: correctVal, explanation: q.explanation };
          }
        };
        if (Array.isArray(mockRow.questions_list)) mockRow.questions_list.forEach(registerQuestion);
        if (Array.isArray(mockRow.sections)) {
          mockRow.sections.forEach(sec => {
            if (Array.isArray(sec.questions)) sec.questions.forEach(registerQuestion);
          });
        }
      }
    }

    // STEP 3: Score every answer + build the ledger update list.
    let totalScore = 0;
    let correctCount = 0;
    let incorrectCount = 0;
    const results = [];
    const ledgerUpserts = [];

    for (const ans of answers) {
      const qid = String(ans.questionId);
      const wasAttempted = ans.selectedOptionIndex !== null && ans.selectedOptionIndex !== undefined && ans.selectedOptionIndex !== "";
      const source = poolAnswerMap[qid] || mockTestsAnswerMap[qid];
      const correctOptionIndex = source ? source.correctOptionIndex : null;
      const explanation = source ? source.explanation : null;
      const selectedOptionIndex = wasAttempted ? parseInt(ans.selectedOptionIndex) : null;
      const hasResolvedAnswer = correctOptionIndex !== null && correctOptionIndex !== undefined;
      const isCorrect = wasAttempted && hasResolvedAnswer && selectedOptionIndex === parseInt(correctOptionIndex);

      const marksVal = parseFloat(String(ans.marks || '2.0').replace('+', '')) || 0;
      const negVal = parseFloat(String(ans.neg || '0.66').replace('-', '')) || 0;
      // Skipped questions never affect score or correct/incorrect counts —
      // they're only included here so the analysis screen can still show
      // the right answer for a question the student didn't attempt.
      const marksAwarded = (!wasAttempted || !hasResolvedAnswer) ? 0 : (isCorrect ? marksVal : -negVal);

      totalScore += marksAwarded;
      if (wasAttempted && hasResolvedAnswer) {
        if (isCorrect) correctCount++; else incorrectCount++;
      }

      results.push({ questionId: qid, isCorrect, correctOptionIndex, explanation, marksAwarded, wasAttempted });

      // Only pool-resolved, ACTUALLY ATTEMPTED questions get logged to the
      // shared ledger — Custom Builder questions were never in the pool,
      // and skipped questions shouldn't count as "seen and mastered/missed".
      if (studentId && wasAttempted && poolAnswerMap[qid]) {
        ledgerUpserts.push({
          student_id: studentId,
          question_id: qid,
          is_correct: isCorrect,
          attempted_at: new Date().toISOString()
        });
      }
    }

    if (ledgerUpserts.length > 0) {
      // record_attempts also bumps times_attempted and, on a student's first
      // attempt only, the question's global attempt_users / correct_count.
      const { error: ledgerErr } = await supabase.rpc('record_attempts', {
        p_student: studentId,
        p_rows: ledgerUpserts.map(r => ({ question_id: r.question_id, is_correct: r.is_correct }))
      });
      if (ledgerErr) console.error("⚠️ Batch ledger update failed (non-blocking):", ledgerErr);
    }

    res.json({
      success: true,
      results,
      totalScore: parseFloat(totalScore.toFixed(2)),
      correctCount,
      incorrectCount
    });

  } catch (error) {
    console.error("❌ Grade Test Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to grade test." });
  }
});

// ----------------------------------------------------------------------
// 🎯 ROUTE: GET QUESTIONS (new engine)
// POST /api/pool/get-questions
//   common:   { count, type?: 'Objective'|'Subjective', origin?: 'ai_labs'|'brainfeed',
//               revealAnswers?: boolean, excludeIds?: uuid[] }
//   mock:     { source: 'mock', examPatternId, sectionKey }
//             (for a choice group, sectionKey is the section the student chose)
//   practice: { source: 'practice', subtopicIds?: int[], subjects?: string[], level?: 1|2,
//               examPatternId?: uuid,
//               focusTag?: string,               one chapter only: this part first ("cube")
//               crossTopic?: { subject, tag } }  a topic across chapters ("battles")
//             or { source: 'practice', offSyllabus: { subject, text }, examPatternId?: uuid }
//             (focusTag and crossTopic come from a match-topic option)
//             examPatternId = the exam the student is preparing for; each
//             subject then uses that exam's syllabus level (else `level`, default 1).
//   paper (required): which paid "paper" these questions belong to.
//     BrainFeed: { ref, label? }  — ref = session id (Load More: its own ref);
//                one ref = one session = NEUX_PER_BRAINFEED_SESSION, 15 questions.
//     AI Labs:   { ref, objectiveCount, subjectiveCount, label? } — ref = test id;
//                the whole paper is charged on its first call.
//   The server charges BEFORE generating (see services/neux.js), never
//   serves more questions than the reservation paid for, and refunds the
//   whole reservation itself if generation fails.
// Response: { success, questions: [...], meta, neuxBalance, charged }
// ----------------------------------------------------------------------
const PAPER_REF_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const rateLimitGetQuestions = createPerMinuteRateLimit('get-questions', 30);

router.post('/api/pool/get-questions', requireAuth, rateLimitGetQuestions, async (req, res) => {
  let paid = null; // set once this call has taken paid question slots
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const body = req.body || {};
    const source = body.source === 'mock' ? 'mock' : 'practice';
    const qType = body.type === 'Subjective' ? 'Subjective' : 'Objective';
    const origin = body.origin === 'brainfeed' ? 'brainfeed' : 'ai_labs';
    const count = Math.min(200, Math.max(1, parseInt(body.count) || 0));
    const excludeIds = (Array.isArray(body.excludeIds) ? body.excludeIds : [])
      .map(String).filter(id => UUID_RE.test(id)).slice(0, 600);

    const paper = (body.paper && typeof body.paper === 'object') ? body.paper : {};
    const paperRef = String(paper.ref || '').trim();
    if (!PAPER_REF_RE.test(paperRef)) {
      return res.status(400).json({ success: false, error: "Missing test reference — please refresh the page and try again." });
    }
    if (origin === 'brainfeed' && (qType !== 'Objective' || count > BRAINFEED_QUESTIONS_PER_SESSION)) {
      return res.status(400).json({ success: false, error: "Invalid BrainFeed request." });
    }

    const meta = await getPoolMeta();
    let scope = null;  // which chapters may be used
    let direct = null; // or a topic outside our syllabus list

    if (source === 'mock') {
      const built = await buildMockScope({ examPatternId: body.examPatternId, sectionKey: String(body.sectionKey || ''), meta });
      if (built.error) return res.status(built.notAvailable ? 422 : 400).json({ success: false, notAvailable: !!built.notAvailable, error: built.error });
      scope = built.scope;
    } else if (body.offSyllabus && typeof body.offSyllabus === 'object') {
      // A topic that matched no chapter: generated directly, never served
      // again from the pool (saved inactive only so it can be graded).
      const subject = String(body.offSyllabus.subject || '');
      const text = cleanAiText(body.offSyllabus.text, 80);
      if (!meta.subjects.has(subject)) return res.status(400).json({ success: false, error: "Choose a subject for this topic." });
      if (text.length < 2) return res.status(400).json({ success: false, error: "Topic missing." });
      console.log(`ℹ️ Off-syllabus topic requested: [${subject}] "${text}"`);
      const examLevels = levelsForExamPattern(body.examPatternId, meta);
      const offLevel = examLevels?.get(subject) ?? (Number(body.level) === 2 ? 2 : 1);
      direct = { key: 'x1', chapter: null, direct: { text }, subject, level: offLevel, need: count, poolable: false };
    } else {
      const level = Number(body.level) === 2 ? 2 : 1;
      const levelBySubject = levelsForExamPattern(body.examPatternId, meta);
      const subtopicIds = (Array.isArray(body.subtopicIds) ? body.subtopicIds : [])
        .map(n => parseInt(n)).filter(Number.isInteger).slice(0, 600); // whole "GK" option = ~190 chapters
      const subjects = (Array.isArray(body.subjects) ? body.subjects : [])
        .map(String).filter(s => meta.subjects.has(s)).slice(0, 20);
      const crossTopic = body.crossTopic && typeof body.crossTopic === 'object'
        ? { subject: String(body.crossTopic.subject || ''), tag: String(body.crossTopic.tag || '') }
        : null;
      const focusTag = typeof body.focusTag === 'string' ? body.focusTag : null;
      const built = buildPracticeScope({ subtopicIds, subjects, focusTag, crossTopic, level, levelBySubject, meta });
      if (built.error) return res.status(400).json({ success: false, error: built.error });
      scope = built.scope;
    }

    // 💎 Charge (once per paper) and take question slots — only after the
    // request is known to be valid, and before anything is generated.
    let objN, subN, amount;
    if (origin === 'brainfeed') {
      objN = BRAINFEED_QUESTIONS_PER_SESSION; subN = 0; amount = NEUX_PER_BRAINFEED_SESSION;
    } else {
      objN = Math.min(1000, Math.max(0, parseInt(paper.objectiveCount) || 0));
      subN = Math.min(1000, Math.max(0, parseInt(paper.subjectiveCount) || 0));
      amount = objN * NEUX_PER_OBJECTIVE_QUESTION + subN * NEUX_PER_SUBJECTIVE_QUESTION;
      if (objN + subN === 0) return res.status(400).json({ success: false, error: "Invalid test size." });
    }
    const paperLabel = cleanAiText(paper.label, 120) || (origin === 'brainfeed' ? 'BrainFeed Session' : 'AI Labs Test');
    const reserved = await reserveNeux({ userId: studentId, feature: origin, reference: paperRef, label: paperLabel, amount, obj: objN, sub: subN });
    if (!reserved.ok) {
      if (reserved.reason === 'INSUFFICIENT_NEUX' || reserved.reason === 'NO_WALLET') {
        return res.status(402).json({
          success: false, insufficientCredits: true, feature: origin, available: reserved.balance, required: amount,
          error: origin === 'brainfeed'
            ? `You need ${amount} NEUX for a BrainFeed session — you have ${reserved.balance}.`
            : `You need ${amount} NEUX for this AI Labs test — you have ${reserved.balance}.`
        });
      }
      return res.status(409).json({ success: false, paperClosed: true, error: "This test was cancelled and refunded. Please start it again." });
    }
    const claimObj = qType === 'Objective' ? count : 0;
    const claimSub = qType === 'Subjective' ? count : 0;
    const claim = await claimReservation({ userId: studentId, feature: origin, reference: paperRef, obj: claimObj, sub: claimSub });
    if (!claim.ok) {
      return res.status(409).json({ success: false, paperClosed: claim.reason === 'RESERVATION_CLOSED', error: "This test already has all the questions it was paid for." });
    }
    paid = { userId: studentId, feature: origin, reference: paperRef, label: paperLabel, claimObj, claimSub };

    let rows, generationFailed;
    if (direct) {
      const made = await generateAndSave({ entries: [direct], qType, meta, origin });
      rows = made.rows.map(({ _key, ...r }) => ({ ...r, _source: 'generated' }));
      generationFailed = made.failed;
    } else {
      ({ rows, generationFailed } = await serveQuestions({ studentId, scope, count, qType, excludeIds, origin, meta }));
    }

    if (!rows.length) {
      const refund = await refundPaid(paid, 'nothing generated');
      if (generationFailed) {
        return res.status(503).json({ success: false, upstreamBusy: true, refunded: true, neuxBalance: refund?.balance, error: "Our question generator is under heavy load right now. Please try again in a few minutes. Your NEUX were not charged." });
      }
      return res.status(500).json({ success: false, refunded: true, neuxBalance: refund?.balance, error: "Could not build questions for this request. Your NEUX were not charged." });
    }

    // Fewer questions than asked: give the unused slots back so the next
    // batch of this paper can use them, and remember that the server saw
    // a shortfall (an AI Labs paper may then be refunded via release-paper).
    const shortBy = count - rows.length;
    let neuxBalance = reserved.balance;
    let refundedUnused = 0;
    if (shortBy > 0) {
      await claimReservation({ userId: studentId, feature: origin, reference: paperRef, obj: claimObj ? -shortBy : 0, sub: claimSub ? -shortBy : 0 });
      if (origin === 'ai_labs') {
        await markReservationFailed({ userId: studentId, feature: origin, reference: paperRef });
      } else {
        // A BrainFeed session is one request: settle it now so the student
        // pays only for the questions they actually got.
        const settled = await settleReservation({ userId: studentId, feature: origin, reference: paperRef });
        refundedUnused = settled.refund;
        neuxBalance = settled.balance;
        if (refundedUnused > 0) console.log(`💎 NEUX unused refund: user=${studentId} brainfeed ref=${paperRef} refund=${refundedUnused} balance=${neuxBalance}`);
      }
    }
    paid = null; // delivered — no refund from here on

    shuffleInPlace(rows);
    const questions = rows.map(r => {
      const chapter = r.subtopic_id ? meta.taxById.get(r.subtopic_id) : null;
      const subject = chapter ? chapter.subject : r.subject;
      const q = {
        id: r.id,
        question: r.question_text,
        options: r.options,
        type: r.type,
        subject: subject || null,
        topic: chapter ? chapter.subtopic : (r.topic || null),
        language: meta.subjects.get(subject)?.question_language === 'hi' ? 'hi' : 'en'
      };
      if (body.revealAnswers === true) {
        q.correctOptionIndex = r.correct_option_index;
        q.explanation = r.explanation;
      }
      return q;
    });

    const tally = (tag) => rows.filter(r => r._source === tag).length;
    res.json({
      success: true,
      questions,
      meta: {
        requested: count,
        servedFromPool: tally('pool'),
        freshlyGenerated: tally('generated'),
        repeats: tally('repeat'),
        shortBy: Math.max(0, count - questions.length)
      },
      neuxBalance,
      charged: reserved.created ? amount - refundedUnused : 0,
      refundedUnused
    });
  } catch (error) {
    console.error("❌ Get Questions Error:", error);
    const refund = paid ? await refundPaid(paid, 'error') : null;
    const refundNote = refund ? " Your NEUX were not charged." : "";
    if (isGeminiBusyError(error)) {
      return res.status(503).json({ success: false, upstreamBusy: true, refunded: !!refund, neuxBalance: refund?.balance, error: "Our question generator is under heavy load right now. Please try again in a few minutes." + refundNote });
    }
    res.status(500).json({ success: false, refunded: !!refund, neuxBalance: refund?.balance, error: "Failed to build questions. Please try again." + refundNote });
  }
});

// A paid get-questions call that produced nothing: the server saw the
// failure itself, so the whole reservation (= the whole paper) is refunded.
async function refundPaid(paid, why) {
  try {
    await claimReservation({ ...paid, obj: -paid.claimObj, sub: -paid.claimSub }).catch(() => {});
    const r = await refundReservation(paid);
    console.log(`💎 NEUX refund (${why}): user=${paid.userId} ${paid.feature} ref=${paid.reference} refunded=${r.refunded} balance=${r.balance}`);
    return r;
  } catch (e) {
    console.error(`❌ NEUX refund FAILED (${why}): user=${paid.userId} ${paid.feature} ref=${paid.reference}`, e);
    return null;
  }
}

// ----------------------------------------------------------------------
// 🎯 ROUTE: MATCH A TYPED TOPIC TO CHAPTERS
// POST /api/pool/match-topic  { text, subjects?: string[], level?: 1|2 }
// Response: { success, match, options }
//   match 'exact'   -> sure hit(s). 1 option: use it directly. 2+: show chips.
//   match 'suggest' -> "Kya aapka matlab ye tha?" chips (fuzzy or AI pick).
//   match 'none'    -> no chapter fits; frontend may offer off-syllabus.
//   option: { label, detail, subject, kind, subtopicIds: [], focusTag?, crossTopic? }
//   (see services/pool/matchTopic.js)
// The typed text never creates a chapter and never reaches the
// generation prompt for matched chapters.
// ----------------------------------------------------------------------
const rateLimitMatchTopic = createPerMinuteRateLimit('match-topic', 40);
router.post('/api/pool/match-topic', requireAuth, rateLimitMatchTopic, async (req, res) => {
  try {
    const text = cleanAiText(req.body?.text, 80);
    if (normAlias(text).length < 2) return res.status(400).json({ success: false, error: "Type a topic name." });

    const meta = await getPoolMeta();
    const level = [1, 2].includes(Number(req.body?.level)) ? Number(req.body.level) : null;
    let subjects = (Array.isArray(req.body?.subjects) ? req.body.subjects : [])
      .map(String).filter(s => meta.subjects.has(s));
    if (!subjects.length) subjects = null;

    // 0) Whole subject ("polity", "science", "gk" ...).
    const synonymSubjects = subjectsForSynonym(text, meta);
    if (synonymSubjects && synonymSubjects.length) {
      const inScope = subjects ? synonymSubjects.filter(s => subjects.includes(s)) : synonymSubjects;
      if (inScope.length) {
        const ids = meta.taxonomy
          .filter(c => inScope.includes(c.subject) && (!level || (c.levels || []).includes(level)))
          .map(c => c.id);
        if (ids.length) {
          return res.json({
            success: true,
            match: 'exact',
            options: [{ label: inScope.join(' + '), detail: 'Whole subject', subject: inScope.length === 1 ? inScope[0] : null, kind: 'subject', subtopicIds: ids }]
          });
        }
      }
    }

    // 1) Exact / fuzzy in the database.
    const { data: rows, error } = await supabase.rpc('match_topic', {
      p_text: text,
      p_subjects: subjects,
      p_level: level
    });
    if (error) throw error;

    const exact = exactOptions({ text, rows: (rows || []).filter(r => r.match_kind !== 'fuzzy'), subjects, level, meta });
    if (exact.length) {
      return res.json({ success: true, match: 'exact', options: exact.slice(0, 8) });
    }

    const fuzzyRows = (rows || []).filter(r => r.match_kind === 'fuzzy');
    const similarTags = similarTagOptions({ text, subjects, level, meta });
    const best = Math.max(0, ...fuzzyRows.map(r => r.score), ...similarTags.map(t => t.score));
    const strongFuzzy = fuzzyRows.filter(r => r.score >= Math.max(0.3, best * 0.75));
    const strongTags = similarTags.filter(t => t.score >= best * 0.75);

    const fuzzyOptions = () => {
      const found = strongFuzzy.filter(r => meta.taxById.has(r.subtopic_id));
      const chapters = found.map(r => meta.taxById.get(r.subtopic_id));
      const options = [
        ...found.map(r => ({ score: r.score, option: chapterOption(meta.taxById.get(r.subtopic_id)) })),
        ...strongTags
      ].sort((a, b) => b.score - a.score).slice(0, 6).map(x => x.option);
      // Several hits inside one topic -> also offer the whole topic.
      const byTopic = new Map();
      for (const c of chapters) {
        const k = `${c.subject}|${c.topic}`;
        if (!byTopic.has(k)) byTopic.set(k, []);
        byTopic.get(k).push(c);
      }
      for (const list of byTopic.values()) {
        if (list.length < 2) continue;
        const all = (meta.taxBySubject.get(list[0].subject) || [])
          .filter(c => c.topic === list[0].topic && (!level || (c.levels || []).includes(level)));
        options.unshift({ label: list[0].topic, detail: `${list[0].subject} · all ${all.length} chapters`, subject: list[0].subject, kind: 'topic', subtopicIds: all.map(c => c.id) });
      }
      return options;
    };

    if (best >= 0.45) {
      return res.json({ success: true, match: 'suggest', options: fuzzyOptions() });
    }

    // 2) Gemini picks from our own chapter list (closed set).
    const aiIds = await aiPickChapters({ text, subjects, level, meta, userId: req.verifiedUserId });
    if (aiIds && aiIds.length) {
      return res.json({ success: true, match: 'suggest', options: aiIds.map(id => chapterOption(meta.taxById.get(id))) });
    }

    // 3) Weak fuzzy hits are better than nothing.
    if (strongFuzzy.length) {
      return res.json({ success: true, match: 'suggest', options: fuzzyOptions() });
    }

    return res.json({ success: true, match: 'none', options: [] });
  } catch (error) {
    console.error("❌ Match Topic Error:", error);
    res.status(500).json({ success: false, error: "Could not check this topic right now. Please try again." });
  }
});

// ----------------------------------------------------------------------
// 🎯 ROUTE: SUBJECT + CHAPTER LIST (for pickers in the frontend)
// GET /api/pool/taxonomy -> { subjects: [{ subject, group, poolEnabled,
//   language, aliases: [search words], chapters: [{ id, topic, subtopic, levels }] }] }
// ----------------------------------------------------------------------
// Search words per subject for the frontend subject picker, built from
// SUBJECT_SYNONYM_LIST so the picker and the topic matcher share one list.
// A word that covers several subjects ("science", "gk") is given to each of them.
function subjectSearchAliases(meta) {
  const bySubject = new Map();
  for (const [words, targets] of SUBJECT_SYNONYM_LIST) {
    const list = targets[0] === '@GA' ? gaSubjects(meta) : targets;
    for (const subject of list) {
      if (!bySubject.has(subject)) bySubject.set(subject, []);
      bySubject.get(subject).push(...words);
    }
  }
  return bySubject;
}

router.get('/api/pool/taxonomy', requireAuth, async (req, res) => {
  try {
    const meta = await getPoolMeta();
    const aliasMap = subjectSearchAliases(meta);
    const subjects = [...meta.subjects.values()]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(s => ({
        subject: s.subject,
        group: s.subject_group,
        poolEnabled: s.pool_enabled,
        language: s.question_language,
        aliases: [...new Set(aliasMap.get(s.subject) || [])],
        chapters: (meta.taxBySubject.get(s.subject) || [])
          .slice()
          .sort((a, b) => a.topic.localeCompare(b.topic) || a.sort_order - b.sort_order)
          .map(c => ({ id: c.id, topic: c.topic, subtopic: c.subtopic, levels: c.levels, focusTags: c.focus_tags || [] }))
      }));
    res.json({ success: true, subjects });
  } catch (error) {
    console.error("❌ Taxonomy Load Error:", error);
    res.status(500).json({ success: false, error: "Could not load subjects." });
  }
});

export default router;
