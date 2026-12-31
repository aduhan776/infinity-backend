import { supabase } from '../lib/supabase.js';
import { UUID_RE } from './textUtils.js';

// 📄 PAPERS
// A paper is what a student takes as a test: a Test Series row (mock_tests)
// or the student's own generated test (ai_generated_tests, ids "AI-...").
//
// Everything about a paper goes by the question's PLACE in it (0 = first
// question), the way TestPortal stores the answers. The question id is not
// enough: Custom Builder starts again at 0 in every section.

// All questions in the order the student sees them. Same order as TestPortal.jsx.
export function paperQuestions(test) {
  if (Array.isArray(test?.sections) && test.sections.length > 0) {
    return test.sections.flatMap((sec, sectionIndex) => (Array.isArray(sec?.questions)
      ? sec.questions.map(q => ({ ...q, sectionIndex, sectionName: sec.name, sectionTime: sec.time }))
      : []));
  }
  return Array.isArray(test?.questions_list) ? test.questions_list : [];
}

// → { id, title, time, questions }, or null when there is no such paper
// (an AI Labs paper of another student counts as "no such paper").
export async function loadPaper(testId, studentId) {
  if (String(testId).startsWith('AI-')) {
    const { data, error } = await supabase
      .from('ai_generated_tests')
      .select('id, title, test_structure')
      .eq('id', testId)
      .eq('user_id', studentId)
      .maybeSingle();
    if (error) throw error;
    const questions = paperQuestions(data?.test_structure);
    if (!questions.length) return null;
    return { id: data.id, title: data.test_structure.title || data.title, time: data.test_structure.time, questions };
  }

  const { data, error } = await supabase
    .from('mock_tests')
    .select('id, title, time, questions_list, sections')
    .eq('id', testId)
    .maybeSingle();
  if (error) throw error;
  const questions = paperQuestions(data);
  if (!questions.length) return null; // unknown id, or one of the folder rows of the Test Series tree
  return { id: data.id, title: data.title, time: data.time, questions };
}

const POOL_IDS_PER_REQUEST = 100; // the ids travel in the URL

// The answer key by place: [{ correct, explanation, fromPool }].
// Questions of the shared pool are looked up there, so a corrected key counts
// at once; all others (Custom Builder) carry their key in the paper itself.
// correct = null: there is no key, the question is left out of the marks.
export async function answerKey(questions) {
  const ids = [...new Set(questions.map(q => String(q.id)).filter(id => UUID_RE.test(id)))];
  const pool = new Map();
  for (let i = 0; i < ids.length; i += POOL_IDS_PER_REQUEST) {
    const { data, error } = await supabase
      .from('question_pool')
      .select('id, correct_option_index, explanation')
      .in('id', ids.slice(i, i + POOL_IDS_PER_REQUEST));
    if (error) throw error;
    (data || []).forEach(row => pool.set(row.id, row));
  }

  return questions.map(q => {
    const row = pool.get(String(q.id).toLowerCase());
    const raw = row ? row.correct_option_index : (q.correct ?? q.correctOptionIndex);
    const correct = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    return {
      correct: Number.isInteger(correct) ? correct : null,
      explanation: (row ? row.explanation : q.explanation) || null,
      fromPool: !!row
    };
  });
}
