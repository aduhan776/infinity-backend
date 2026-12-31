import { cleanAiText } from '../examPatterns.js';
import { generateAndSave } from './generator.js';
import { buildMockScope, buildPracticeScope, levelsForExamPattern } from './planner.js';
import { serveQuestions } from './serving.js';

// ----------------------------------------------------------------------
// One "source" = where the questions of a section come from:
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
// ----------------------------------------------------------------------

// Only the known fields of a source sent by the browser, in a safe shape.
export function cleanSource(raw, meta) {
  const body = raw && typeof raw === 'object' ? raw : {};
  const examPatternId = body.examPatternId ? String(body.examPatternId) : null;
  if (body.source === 'mock') return { source: 'mock', examPatternId, sectionKey: String(body.sectionKey || '') };

  const source = { source: 'practice', examPatternId, level: Number(body.level) === 2 ? 2 : 1 };
  if (body.offSyllabus && typeof body.offSyllabus === 'object') {
    source.offSyllabus = { subject: String(body.offSyllabus.subject || ''), text: cleanAiText(body.offSyllabus.text, 80) };
    return source;
  }
  source.subtopicIds = (Array.isArray(body.subtopicIds) ? body.subtopicIds : [])
    .map(n => parseInt(n)).filter(Number.isInteger).slice(0, 600); // whole "GK" option = ~190 chapters
  source.subjects = (Array.isArray(body.subjects) ? body.subjects : [])
    .map(String).filter(s => meta.subjects.has(s)).slice(0, 20);
  if (typeof body.focusTag === 'string') source.focusTag = body.focusTag.slice(0, 200);
  if (body.crossTopic && typeof body.crossTopic === 'object') {
    source.crossTopic = { subject: String(body.crossTopic.subject || ''), tag: String(body.crossTopic.tag || '').slice(0, 200) };
  }
  return source;
}

// → { scope } | { direct } (a topic outside our chapter list) | { error, notAvailable? }
export async function resolveSource(source, meta) {
  if (source.source === 'mock') {
    return buildMockScope({ examPatternId: source.examPatternId, sectionKey: source.sectionKey, meta });
  }
  const levelBySubject = levelsForExamPattern(source.examPatternId, meta);
  if (source.offSyllabus) {
    const { subject, text } = source.offSyllabus;
    if (!meta.subjects.has(subject)) return { error: "Choose a subject for this topic." };
    if (text.length < 2) return { error: "Topic missing." };
    return { direct: { subject, text, level: levelBySubject?.get(subject) ?? source.level } };
  }
  return buildPracticeScope({
    subtopicIds: source.subtopicIds, subjects: source.subjects, focusTag: source.focusTag || null,
    crossTopic: source.crossTopic || null, level: source.level, levelBySubject, meta
  });
}

// `count` questions of a resolved source → { rows, generationFailed }
// avoid: rows this order already has (only needed for topics outside the list,
// which have no chapter to compare new questions with).
export async function getQuestions({ resolved, studentId, count, qType, excludeIds, avoid, origin, meta }) {
  if (!resolved.direct) {
    return serveQuestions({ studentId, scope: resolved.scope, count, qType, excludeIds, origin, meta });
  }
  // Generated directly, never served again from the pool (saved inactive only
  // so it can be graded).
  const { subject, text, level } = resolved.direct;
  console.log(`ℹ️ Off-syllabus topic requested: [${subject}] "${text}"`);
  const made = await generateAndSave({
    entries: [{ key: 'x1', chapter: null, direct: { text }, avoid, subject, level, need: count, poolable: false }],
    qType, meta, origin
  });
  return { rows: made.rows, generationFailed: made.failed };
}
