import { supabase } from '../lib/supabase.js';
import { answerKey, loadPaper } from './papers.js';
import { UUID_RE } from './textUtils.js';

// 📝 ATTEMPTS — marking, saving and reading a submitted test (31 Dec 2026)
// The browser sends only what the student did: answers, photos, time. The
// marks, the answer key and the ranking are made here, and the right answers
// leave the server only together with a saved attempt.

const MAX_ANSWER_CHARS = 20000;
const MAX_FILES_PER_QUESTION = 10;
const PASS_SHARE = 0.3; // a written answer with 30% of the marks counts as "right" for the question statistics

const ATTEMPT_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

// The browser makes the id when the test starts: "<test id>_<time in ms>".
export const isAttemptIdFor = (attemptId, testId) =>
  typeof attemptId === 'string' && typeof testId === 'string' && ATTEMPT_ID_RE.test(attemptId)
  && attemptId.startsWith(`${testId}_`) && /^\d+$/.test(attemptId.slice(testId.length + 1));

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// "+2.0", "-0.50", 2 → the amount without its sign.
const amount = (value, fallback) => {
  const n = Math.abs(parseFloat(value ?? fallback));
  return Number.isFinite(n) ? n : 0;
};
export const maxMarksOf = (question) => amount(question.marks, 10) || 10; // written questions

// ---- What the student did, reduced to what belongs to this paper ----

// Option number for multiple choice, text for written questions.
export function cleanAnswers(questions, raw) {
  const answers = {};
  if (!isObject(raw)) return answers;
  questions.forEach((q, i) => {
    const value = raw[i];
    if (value === null || value === undefined || value === '') return;
    if (q.type === 'Subjective') {
      const text = String(value).slice(0, MAX_ANSWER_CHARS);
      if (text.trim()) answers[i] = text;
    } else {
      const option = Number(value);
      const count = Array.isArray(q.options) && q.options.length ? q.options.length : 4;
      if (Number.isInteger(option) && option >= 0 && option < count) answers[i] = option;
    }
  });
  return answers;
}

// Photos of written answers. Only files in the student's own folder.
export function cleanFiles(raw, studentId) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(f => typeof f?.path === 'string' && f.path.startsWith(`${studentId}/`) && !f.path.includes('..') && f.path.length <= 500)
    .slice(0, MAX_FILES_PER_QUESTION)
    .map(f => ({ name: String(f.name || '').slice(0, 200), type: String(f.type || 'image/jpeg').slice(0, 100), path: f.path }));
}

function cleanUploads(questions, raw, studentId) {
  const uploads = {};
  if (!isObject(raw)) return uploads;
  questions.forEach((q, i) => {
    if (q.type !== 'Subjective') return;
    const files = cleanFiles(raw[i], studentId);
    if (files.length) uploads[i] = files;
  });
  return uploads;
}

const seconds = (value) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), 7 * 24 * 3600) : 0;
};

function cleanTimes(questions, raw) {
  const times = {};
  if (!isObject(raw)) return times;
  questions.forEach((_, i) => { if (raw[i]) times[i] = seconds(raw[i]); });
  return times;
}

// ---- Marking ----

// evaluations: Map(place → { score, ai_evaluation }) of the written answers.
export function markPaper({ questions, key, answers, evaluations }) {
  let score = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  const subjective = []; // stored with the attempt
  const ledger = [];     // pool statistics (record_attempts)

  questions.forEach((q, i) => {
    if (q.type === 'Subjective') {
      const checked = evaluations.get(i);
      if (!checked) return;
      score += checked.score;
      subjective.push({ question_id: q.id ?? null, question_index: i, marks_awarded: checked.score, ai_remark: checked.ai_evaluation || null });
      if (UUID_RE.test(String(q.id))) ledger.push({ question_id: q.id, is_correct: checked.score / maxMarksOf(q) >= PASS_SHARE });
      return;
    }
    const { correct, fromPool } = key[i];
    if (answers[i] === undefined || correct === null) return;
    const isCorrect = answers[i] === correct;
    if (isCorrect) { correctCount++; score += amount(q.marks, 2); } else { incorrectCount++; score -= amount(q.neg, 0.66); }
    if (fromPool) ledger.push({ question_id: q.id, is_correct: isCorrect });
  });

  const attempted = correctCount + incorrectCount;
  return {
    score: Number(score.toFixed(2)),
    accuracy: attempted ? Math.round((correctCount / attempted) * 100) : 0,
    correctCount,
    incorrectCount,
    subjective,
    ledger
  };
}

// ---- Written answers that were checked but not submitted yet ----

export async function loadEvaluations(studentId, attemptId) {
  const { data, error } = await supabase
    .from('subjective_evaluations')
    .select('question_index, answer, files, score, ai_evaluation')
    .eq('user_id', studentId)
    .eq('attempt_id', attemptId);
  if (error) throw error;
  return new Map((data || []).map(row => [row.question_index, { ...row, score: Number(row.score) || 0 }]));
}

const pathsOf = (files) => (files || []).map(f => f.path).join('\n');
export const isSameAnswer = (stored, text, files) =>
  !!stored && stored.answer === (text || '') && pathsOf(stored.files) === pathsOf(files);

// ---- Saving and reading ----

export async function findAttempt(attemptId) {
  const { data, error } = await supabase.from('test_sessions').select('*').eq('id', attemptId).maybeSingle();
  if (error) throw error;
  return data;
}

// The attempt with its paper and the right answers, as TestPortal (right after
// the submit) and AnalysisPortal (later, any device) show it.
function attemptView(row, paper, key) {
  const checked = new Map();
  (Array.isArray(row.subjective_results) ? row.subjective_results : []).forEach(r => {
    // Attempts saved before 31 Dec 2026 name the question by id only.
    const place = Number.isInteger(r.question_index) ? r.question_index : paper.questions.findIndex(q => String(q.id) === String(r.question_id));
    checked.set(place, r);
  });
  return {
    attempt: {
      id: row.id,
      testId: row.test_id,
      title: row.title || paper.title,
      score: row.score,
      accuracy: Number(row.accuracy) || 0,
      answers: row.answers || {},
      uploads: row.uploads || {},
      timeTracker: row.time_tracker || {},
      rawSeconds: row.raw_seconds ?? (row.time_left || 0) * 60,
      time: paper.time || null,
      createdAt: row.created_at
    },
    questions: paper.questions.map((q, i) => {
      const { correctOptionIndex, ...rest } = q; // eslint-disable-line no-unused-vars
      const result = checked.get(i);
      return {
        ...rest,
        correct: key[i].correct,
        explanation: key[i].explanation,
        ...(result ? { score_given: Number(result.marks_awarded) || 0, ai_evaluation: result.ai_remark } : {})
      };
    })
  };
}

// → the view of a saved attempt of this student; null when there is none;
// { paperGone: true } when its test does not exist any more.
export async function readAttempt(studentId, attemptId, known = {}) {
  const row = known.row || await findAttempt(attemptId);
  if (!row || row.user_id !== studentId || row.status !== 'submitted') return null;
  const paper = known.paper || await loadPaper(row.test_id, studentId);
  if (!paper) return { paperGone: true };
  return attemptView(row, paper, known.key || await answerKey(paper.questions));
}

const fileCounts = (uploads) => Object.entries(uploads || {}).map(([place, files]) => `${place}:${files.length}`).sort().join();
function isSameWork(row, answers, uploads) {
  const stored = row.answers || {};
  const places = Object.keys(answers);
  return places.length === Object.keys(stored).length && places.every(place => stored[place] === answers[place])
    && fileCounts(row.uploads) === fileCounts(uploads);
}

// body: { attemptId, testId, answers, uploads, timeTracker, rawSeconds }
// → { ok: true, alreadySaved, view } | { ok: false, status, error, ...details }
export async function submitAttempt(studentId, body) {
  const { attemptId, testId } = body;
  if (!isAttemptIdFor(attemptId, testId)) return { ok: false, status: 400, error: 'This test could not be recognised. Please reload the page.' };

  const paper = await loadPaper(testId, studentId);
  if (!paper) return { ok: false, status: 404, error: 'This test is not available any more.' };

  const { questions } = paper;
  const answers = cleanAnswers(questions, body.answers);
  const uploads = cleanUploads(questions, body.uploads, studentId);

  // Submitted before (second press, or the first result got lost on the way)?
  // Then the saved result is the answer. Other answers under the same id are a
  // new run that was resumed from an old draft: the browser sends it again with
  // a new id (attemptIdUsed).
  const existing = await findAttempt(attemptId);
  if (existing) {
    const own = existing.user_id === studentId && existing.status === 'submitted';
    if (!own || !isSameWork(existing, answers, uploads)) {
      return { ok: false, status: 409, attemptIdUsed: true, error: 'This test could not be saved. Please submit again.' };
    }
    return { ok: true, alreadySaved: true, view: await readAttempt(studentId, attemptId, { row: existing, paper }) };
  }

  // Marks of written answers come only from our own check, and only for exactly
  // the answer that was checked (routes/subjective.js).
  const evaluations = new Map();
  if (questions.some(q => q.type === 'Subjective')) {
    const stored = await loadEvaluations(studentId, attemptId);
    const unchecked = [];
    questions.forEach((q, i) => {
      if (q.type !== 'Subjective' || (answers[i] === undefined && !uploads[i])) return;
      if (isSameAnswer(stored.get(i), answers[i], uploads[i])) evaluations.set(i, stored.get(i));
      else unchecked.push(i);
    });
    if (unchecked.length) {
      return { ok: false, status: 409, needsEvaluation: unchecked, error: 'Some written answers are not checked yet. Please submit again.' };
    }
  }

  const key = await answerKey(questions);
  const marked = markPaper({ questions, key, answers, evaluations });

  const { data: created, error } = await supabase.rpc('save_test_attempt', {
    p_user: studentId,
    p_attempt: attemptId,
    p_test: testId,
    p_title: paper.title || 'Test',
    p_score: marked.score,
    p_accuracy: marked.accuracy,
    p_raw_seconds: seconds(body.rawSeconds),
    p_answers: answers,
    p_uploads: uploads,
    p_time_tracker: cleanTimes(questions, body.timeTracker),
    p_question_ids: questions.map(q => q.id ?? null),
    p_subjective: marked.subjective,
    p_ledger: marked.ledger
  });
  if (error) throw error;

  // created = false: the same attempt came twice at the same moment.
  const view = await readAttempt(studentId, attemptId, { paper, key });
  if (!view) return { ok: false, status: 409, attemptIdUsed: true, error: 'This test could not be saved. Please submit again.' };
  return { ok: true, alreadySaved: !created, view };
}

// ---- How the others did (Solutions, Test Series only) ----

const MIN_FOR_AVERAGE = 2;  // with one student the "average" is the student's own time
const MIN_FOR_SHARE = 10;   // "38% got it right" says nothing with two or three students

// Per question: average time and how many percent had it right, from the first
// attempts only (database function get_question_stats). Answers without a right
// option to compare with (written, no key) get no share.
// rows: [{ place, answered, avg_seconds, picks: { "<option>": count } }]
// → { "<place>": { avgSeconds, rightShare } }, null = too few students.
export function questionStats(rows, key) {
  const stats = {};
  (rows || []).forEach(({ place, answered, avg_seconds: avgSeconds, picks }) => {
    const correct = key[place]?.correct ?? null;
    const chosen = Object.values(picks || {}).reduce((sum, n) => sum + n, 0);
    stats[place] = {
      avgSeconds: answered >= MIN_FOR_AVERAGE && avgSeconds ? avgSeconds : null,
      rightShare: correct !== null && chosen >= MIN_FOR_SHARE ? Math.round(((picks[correct] || 0) / chosen) * 100) : null
    };
  });
  return stats;
}

// → the stats of the paper of this attempt, {} for an AI Labs paper, null when
// the attempt is not one of this student: who has not taken the test must not
// learn from the numbers which answers are right.
export async function readQuestionStats(studentId, attemptId) {
  const row = await findAttempt(attemptId);
  if (!row || row.user_id !== studentId || row.status !== 'submitted') return null;
  if (String(row.test_id).startsWith('AI-')) return {};
  const [paper, { data, error }] = await Promise.all([
    loadPaper(row.test_id, studentId),
    supabase.rpc('get_question_stats', { p_test_id: row.test_id })
  ]);
  if (error) throw error;
  return paper ? questionStats(data, await answerKey(paper.questions)) : {};
}
