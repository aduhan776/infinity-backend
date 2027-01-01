import { supabase } from '../lib/supabase.js';
import { figureKey } from './textUtils.js';

// ======================================================================
// 📤 UPLOADING A TEST SERIES PAPER FROM ONE FILE (2 Jan 2027)
// Pool Import → "Upload test paper". The file holds everything:
//   { title, time, marks, negative, count?,
//     place: { category, series, section, subGroup? },
//     questions: [...]                       a paper without sections, or
//     sections: [{ name, time?, count?, questions: [...] }],
//     sectionalTiming?: true }               every section then needs its time
//   question: { question, image?, options: [4], answer: "A"-"D", explanation }
//   negative: 1, 0.5 or "1/3"
// Missing folders are made with the paper, all or nothing (database function
// admin_publish_paper). Nothing is saved while there is a single problem.
// ======================================================================

const MAX_QUESTIONS = 300;
const MAX_MINUTES = 600;
const MAX_NAME = 100;
const LEVELS = [
  ['category', 'category_name', 'Category'],
  ['series', 'series_name', 'Series'],
  ['section', 'sub_section', 'Section'],
  ['subGroup', 'sub_group', 'Sub-group']
];

const clean = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim() : '');
const nameKey = (value) => clean(value).toLowerCase();

// 1, "0.25" or "1/3" → number. The sign does not matter. null = not a number.
function readMarks(value) {
  const text = clean(value).replace(/^[+−-]/, '');
  const m = text.match(/^(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?$/);
  if (!m || (m[2] !== undefined && Number(m[2]) === 0)) return null;
  return Number(m[1]) / Number(m[2] ?? 1);
}
// 1 → "1.0", 0.25 → "0.25", 1/3 → "0.3333". Four places, so that three wrong
// answers at 1/3 cost 1 mark and not 0.99.
const marksText = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(Number(n.toFixed(4))));

// A spelling that is probably meant to be the same folder.
function looksAlike(a, b) {
  const [x, y] = [nameKey(a), nameKey(b)];
  if (x.replace(/\D/g, '') !== y.replace(/\D/g, '')) return false; // "neet 2026" and "neet 2027"
  const [p, q] = [x, y].map(s => s.replace(/[^\p{L}\p{N}]/gu, ''));
  if (p === q || (p.length > 3 && q.startsWith(p)) || (q.length > 3 && p.startsWith(q))) return true;
  if (Math.min(p.length, q.length) < 5 || Math.abs(p.length - q.length) > 1) return false;
  let i = 0;
  while (i < p.length && p[i] === q[i]) i++;
  return p.slice(i + 1) === q.slice(i + 1) || p.slice(i) === q.slice(i + 1) || p.slice(i + 1) === q.slice(i);
}

// Where the paper goes. A folder that exists keeps its own spelling.
// → { folders: [{ level, name, isNew, similar }], names: {column: name}, taken }
function resolvePlace(rows, place, title) {
  const names = { category_name: null, series_name: null, sub_section: null, sub_group: null };
  const folders = [];
  let inside = rows;
  for (const [field, column, level] of LEVELS) {
    const wanted = clean(place?.[field]);
    if (!wanted) break;
    const here = [...new Set(inside.map(r => r[column]).filter(Boolean))];
    const found = here.find(n => nameKey(n) === nameKey(wanted));
    names[column] = found || wanted;
    folders.push({ level, name: names[column], isNew: !found, similar: found ? [] : here.filter(n => looksAlike(n, wanted)) });
    inside = found ? inside.filter(r => r[column] === found) : [];
  }
  const taken = inside.some(r => r.title && nameKey(r.title) === nameKey(title)
    && Object.entries(names).every(([column, name]) => (r[column] || null) === name));
  return { folders, names, taken };
}

// raw: the file; inspect: checks one question (routes/adminPool.js)
// → { problems, warnings, place, summary, questions (as they came), row, files }
export async function readPaper(raw, inspect) {
  const problems = [];
  const warnings = [];
  const bad = (message, no = null) => problems.push({ no, message });

  const title = clean(raw?.title);
  if (!title) bad('The title is missing.');
  LEVELS.slice(0, 3).forEach(([field, , level]) => { if (!clean(raw?.place?.[field])) bad(`The ${level.toLowerCase()} is missing in "place".`); });
  if ([title, ...LEVELS.map(([field]) => clean(raw?.place?.[field]))].some(t => t.length > MAX_NAME)) bad(`Title and folder names can have at most ${MAX_NAME} characters.`);

  const minutes = Number(raw?.time);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) bad('The time must be a whole number of minutes.');
  const marks = readMarks(raw?.marks);
  if (!marks) bad('The marks for a right answer are missing.');
  const negative = readMarks(raw?.negative);
  if (negative === null) bad('The marks for a wrong answer are missing (write 0 if there are none).');
  else if (marks && negative > marks) bad('A wrong answer costs more than a right answer gives.');

  const hasSections = Array.isArray(raw?.sections) && raw.sections.length > 0;
  if (hasSections && Array.isArray(raw?.questions) && raw.questions.length) bad('The file has both "questions" and "sections". Only one of them can be used.');
  const parts = hasSections
    ? raw.sections.map(s => ({ name: clean(s?.name), time: s?.time, count: s?.count, list: Array.isArray(s?.questions) ? s.questions : [] }))
    : [{ name: '', list: Array.isArray(raw?.questions) ? raw.questions : [] }];
  const timed = raw?.sectionalTiming === true;
  const total = parts.reduce((n, p) => n + p.list.length, 0);
  if (!total) bad('There are no questions in the file.');
  if (total > MAX_QUESTIONS) return { problems: [{ no: null, message: `At most ${MAX_QUESTIONS} questions in one paper.` }], warnings, place: [], summary: null, questions: [] };
  if (raw?.count !== undefined && Number(raw.count) !== total) bad(`The file should have ${clean(raw.count)} questions but has ${total}.`);
  if (hasSections) {
    parts.forEach((p, i) => {
      const label = p.name || `Section ${i + 1}`;
      if (!p.name) bad(`Section ${i + 1} has no name.`);
      if (!p.list.length) bad(`"${label}" has no questions.`);
      if (p.count !== undefined && Number(p.count) !== p.list.length) bad(`"${label}" should have ${clean(p.count)} questions but has ${p.list.length}.`);
      if (timed && !(Number.isInteger(Number(p.time)) && Number(p.time) > 0)) bad(`"${label}" needs its time in minutes.`);
    });
    if (new Set(parts.map(p => nameKey(p.name))).size < parts.length) bad('Two sections have the same name.');
    if (timed && parts.reduce((n, p) => n + Number(p.time), 0) !== minutes) bad('The times of the sections do not add up to the time of the paper.');
  } else if (timed) bad('Sectional timing needs sections.');

  const files = [];
  const questions = [];
  const seen = new Map();
  const letters = [0, 0, 0, 0];
  let noExplanation = 0;
  let no = 0;
  const stored = parts.map(part => part.list.map((item, i) => {
    no += 1;
    const answer = clean(item?.answer).toUpperCase();
    const correct = /^[A-D]$/.test(answer) ? 'ABCD'.indexOf(answer) : null;
    const r = inspect({ question: item?.question, image: item?.image, options: item?.options, correctOptionIndex: correct, explanation: item?.explanation });
    r.messages.forEach(message => bad(message, no));
    [['question', r.q.question], ['explanation', r.q.explanation], ...r.q.options.map((o, k) => [`option ${'ABCD'[k]}`, o])].forEach(([where, text]) => {
      if ((String(text).match(/(?<!\\)\$/g) || []).length % 2) bad(`A "$" is missing in the ${where}.`, no);
    });
    files.push(...r.files);
    questions.push({ ...r.shown, section: part.name });
    if (correct !== null) letters[correct] += 1;
    if (!r.q.explanation) noExplanation += 1;
    const key = `${nameKey(r.q.question)}|${figureKey(r.q.image, r.q.options)}`;
    if (seen.has(key)) warnings.push({ no, message: `Same question as question ${seen.get(key)}.` }); else seen.set(key, no);
    return {
      id: i, question: r.q.question, options: r.q.options, correct, explanation: r.q.explanation || null, type: 'Objective',
      marks: `+${marksText(marks || 0)}`, neg: `-${marksText(negative || 0)}`, ...(r.q.image ? { image: r.q.image } : {})
    };
  }));
  if (noExplanation) warnings.push({ no: null, message: `${noExplanation} question(s) without an explanation.` });
  if (total >= 20 && letters.some(n => n < total * 0.15 || n > total * 0.4)) {
    warnings.push({ no: null, message: `The right answers are uneven: A ${letters[0]}, B ${letters[1]}, C ${letters[2]}, D ${letters[3]}.` });
  }

  const { data, error } = await supabase.from('mock_tests').select('category_name, series_name, sub_section, sub_group, title');
  if (error) throw error;
  const { folders, names, taken } = resolvePlace(data || [], raw?.place, title);
  if (taken) bad(`"${title}" is already in this folder. Use another title.`);

  return {
    problems, warnings, files, questions, place: folders,
    summary: {
      title, minutes, count: total, marks: marks && `+${Number(marks.toFixed(4))}`, negative: clean(raw?.negative), timed,
      pictures: questions.filter(q => q.image || q.options.some(o => o.startsWith('<svg') || o.startsWith('data:image/'))).length,
      sections: hasSections ? parts.map(p => ({ name: p.name, count: p.list.length, time: timed ? Number(p.time) : null })) : []
    },
    row: {
      ...names, title, time: minutes, questions: total, has_sectional_timing: timed,
      questions_list: hasSections ? [] : stored[0],
      sections: hasSections ? parts.map((p, i) => ({ name: p.name, ...(timed ? { time: Number(p.time) } : {}), questions: stored[i] })) : null
    }
  };
}

// → the id of the new paper, or null when the same title came in meanwhile.
export async function publishPaper(row) {
  const { data, error } = await supabase.rpc('admin_publish_paper', { p_paper: row });
  if (error) {
    if (/PAPER_EXISTS/.test(error.message || '')) return null;
    throw error;
  }
  return data;
}
