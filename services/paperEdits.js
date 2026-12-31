import { createHash } from 'node:crypto';
import { supabase } from '../lib/supabase.js';
import { cleanAnswers, markPaper } from './attempts.js';
import { answerKey, paperQuestions } from './papers.js';
import { UUID_RE } from './textUtils.js';

// ======================================================================
// ✏️ CORRECTING A PUBLISHED TEST SERIES PAPER (1 Jan 2027)
// All questions of a paper are in one row (mock_tests), so the corrected ones
// are saved together, all or nothing (admin_save_paper_questions).
// When a right answer changed, the attempts that answered that question are
// marked again by the same rules as a submit, and the rank with them. Attempts
// store the NUMBER of the chosen option, so options must keep their places.
// ======================================================================

const PAGE = 500;
const MAX_TRIES = 3;
const LATE_CHECK_MS = 15 * 1000;

const keyOf = (q) => {
  const n = Number.parseInt(q?.correct ?? q?.correctOptionIndex, 10);
  return Number.isInteger(n) ? n : null;
};

// Tells whether the admin's copy of a question is still the saved one.
export const questionVersion = (q) => createHash('sha256').update(JSON.stringify(q)).digest('hex').slice(0, 16);

// Where each question is inside the row. Same order as paperQuestions().
function placesOf(test) {
  if (Array.isArray(test.sections) && test.sections.length > 0) {
    return test.sections.flatMap((sec, s) => (Array.isArray(sec?.questions) ? sec.questions.map((_, i) => ['sections', String(s), 'questions', String(i)]) : []));
  }
  return (test.questions_list || []).map((_, i) => ['questions_list', String(i)]);
}
const at = (test, path) => path.reduce((v, k) => v?.[k], test);

export async function readTest(testId) {
  const { data, error } = await supabase.from('mock_tests').select('id, title, category_name, questions_list, sections').eq('id', testId).maybeSingle();
  if (error) throw error;
  return data;
}

// The question exactly as it is stored; number 1 = first question.
export const storedQuestion = (test, no) => at(test, placesOf(test)[no - 1] || ['none']) || null;

const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();

// An option that stands on another place now than before.
function movedOption(before, after) {
  return after.some((o, i) => !same(o, before[i]) && before.some((old, j) => j !== i && same(o, old)));
}

// → { change } | { problem }
function planChange(test, edit, inspect) {
  const path = placesOf(test)[edit.questionNo - 1];
  const old = path && at(test, path);
  if (!old) return { problem: 'This question is not in the paper any more. Reload the list.' };
  if (UUID_RE.test(String(old.id))) return { problem: 'This question belongs to the question pool. Correct it there.' };
  if (old.type === 'Subjective') return { problem: 'Written questions cannot be edited here.' };
  if (questionVersion(old) !== edit.version) return { problem: 'This question was changed meanwhile. Undo your change, reload the list and edit it again.' };

  const { q, files, messages, tidy } = inspect(edit.question, old);
  if (messages.length) return { problem: messages.join('; ') };
  if (new Set(q.options.map(o => o.toLowerCase())).size < q.options.length) return { problem: 'Two options are the same.' };
  if (movedOption(tidy(old.options || []), q.options)) {
    return { problem: 'The options must keep their places, because attempts store the option number. To change the right answer, tick another option.' };
  }

  const next = { ...old, question: q.question, options: q.options, correct: q.correctOptionIndex };
  delete next.correctOptionIndex;
  if (q.explanation || old.explanation) next.explanation = q.explanation || null;
  if (q.image) next.image = q.image; else delete next.image;
  const { correct, explanation, ...shown } = next; // eslint-disable-line no-unused-vars
  return { files, change: { no: edit.questionNo, path, old, new: next, shown, lastReportId: edit.lastReportId ?? null } };
}

async function submittedAttempts(testId) {
  const rows = [];
  for (;;) {
    const { data, error } = await supabase.from('test_sessions')
      .select('id, score, accuracy, answers, subjective_results')
      .eq('test_id', testId).eq('status', 'submitted').order('id').range(rows.length, rows.length + PAGE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE) return rows;
  }
}

// New marks of the attempts that answered one of the questions at `places`.
async function newMarks(questions, attempts, places) {
  const key = await answerKey(questions);
  const marks = [];
  for (const row of attempts) {
    const answers = cleanAnswers(questions, row.answers);
    if (!places.some(i => answers[i] !== undefined)) continue;
    const evaluations = new Map((row.subjective_results || []).map(r => [
      Number.isInteger(r.question_index) ? r.question_index : questions.findIndex(q => String(q.id) === String(r.question_id)),
      { score: Number(r.marks_awarded) || 0 }
    ]));
    const { score, accuracy } = markPaper({ questions, key, answers, evaluations });
    if (score !== Number(row.score) || accuracy !== Number(row.accuracy)) marks.push({ id: row.id, score, accuracy });
  }
  return marks;
}

const save = (testId, changes, known, marks, adminId) => supabase.rpc('admin_save_paper_questions', {
  p_test: testId, p_changes: changes, p_known: known, p_marks: marks, p_admin: adminId
});

// A student who submitted in the very moment of the save was still marked with
// the old key: look once more a little later.
function checkLateSubmits(testId, places, adminId) {
  setTimeout(async () => {
    try {
      const test = await readTest(testId);
      if (!test) return;
      const marks = await newMarks(paperQuestions(test), await submittedAttempts(testId), places);
      if (!marks.length) return;
      const { error } = await save(testId, [], null, marks, adminId);
      if (error) throw error;
      console.log(`✏️ ${testId}: ${marks.length} late attempt(s) marked again`);
    } catch (error) {
      console.error(`❌ Late attempts of ${testId} could not be checked:`, error.message || error);
    }
  }, LATE_CHECK_MS).unref();
}

// edits: [{ questionNo, version, question, lastReportId }]
// inspect(question, old) → { q, files, messages, tidy }
// → { status, error }                     nothing saved, the paper is gone
//   { saved: false, problems: [{ questionNo, message }] }
//   { saved: false, confirm: { attempts } }   marks would change, not confirmed yet
//   { saved: true, questions, attempts }
export async function savePaperEdits({ testId, edits, confirmed, adminId, inspect, upload }) {
  for (let attempt = 1; ; attempt++) {
    const test = await readTest(testId);
    if (!test) return { status: 404, error: 'This paper does not exist any more.' };

    const plans = edits.map(edit => ({ questionNo: edit.questionNo, ...planChange(test, edit, inspect) }));
    const problems = plans.filter(p => p.problem).map(({ questionNo, problem }) => ({ questionNo, message: problem }));
    if (problems.length) return { saved: false, problems };
    const changes = plans.map(p => p.change);

    const rekeyed = changes.filter(c => keyOf(c.old) !== keyOf(c.new)).map(c => c.no - 1);
    let known = null;
    let marks = [];
    if (rekeyed.length) {
      const attempts = await submittedAttempts(testId);
      const byPlace = new Map(changes.map(c => [c.no - 1, c.new]));
      known = attempts.map(a => a.id);
      marks = await newMarks(paperQuestions(test).map((q, i) => (byPlace.has(i) ? { ...q, ...byPlace.get(i) } : q)), attempts, rekeyed);
      if (marks.length && !confirmed) return { saved: false, confirm: { attempts: marks.length } };
    }

    await upload(plans.flatMap(p => p.files));
    const { error } = await save(testId, changes, known, marks, adminId);
    if (!error) {
      if (rekeyed.length) checkLateSubmits(testId, rekeyed, adminId);
      return { saved: true, questions: changes.length, attempts: marks.length };
    }
    if (!/PAPER_CHANGED|ATTEMPTS_CHANGED|PAPER_GONE/.test(error.message) || attempt === MAX_TRIES) throw error;
  }
}
