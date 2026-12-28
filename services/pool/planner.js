import { getExamPatternIndex } from '../examPatterns.js';
import { UUID_RE } from '../textUtils.js';
import { fallbackSyllabusForSection } from './meta.js';

// ----------------------------------------------------------------------
// WHAT a request may be built from: its "scope".
//   {
//     subjects: [{ subject, weight, chapters: [{ chapter, level }] }],
//     focusTag: null | tag             only one chapter, this tag first ("cube")
//     cross:    null | { tag, label }  only questions of this topic ("battles")
//   }
// HOW MANY come from each topic, chapter and tag is worked out in
// serving.js (rules in shares.js).
// ----------------------------------------------------------------------

function chapterLevel(chapter, wantedLevel) {
  const levels = Array.isArray(chapter.levels) && chapter.levels.length ? chapter.levels : [1];
  return levels.includes(wantedLevel) ? wantedLevel : Math.min(...levels);
}

// Mock: one section of an exam pattern. The exam's own subject weights decide
// how the section is shared over its subjects.
export async function buildMockScope({ examPatternId, sectionKey, meta }) {
  if (!UUID_RE.test(String(examPatternId || ''))) return { error: "Exam pattern missing." };
  const index = await getExamPatternIndex();
  const pattern = index.byId.get(examPatternId);
  if (!pattern) return { error: "Exam pattern not found." };

  const section = (pattern.sections || []).find(s => s.key === sectionKey);
  if (!section) return { error: "Section not found in this exam pattern." };

  let syllabus = meta.syllabusBySection.get(`${examPatternId}:${sectionKey}`) || [];
  if (!syllabus.length) syllabus = fallbackSyllabusForSection(section, meta);
  if (!syllabus.length) return { notAvailable: true, error: `Practice is not available for "${section.name}" yet.` };

  // Drop subjects that have no chapter at the required level.
  const subjects = syllabus
    .map(r => {
      const level = Number(r.level) === 2 ? 2 : 1;
      const excluded = new Set(r.exclude_subtopics || []);
      const chapters = (meta.taxBySubject.get(r.subject) || [])
        .filter(c => (c.levels || []).includes(level) && !excluded.has(c.id))
        .map(chapter => ({ chapter, level }));
      return { subject: r.subject, weight: Number(r.weight) || 1, chapters };
    })
    .filter(s => s.chapters.length);
  if (!subjects.length) return { notAvailable: true, error: `Practice is not available for "${section.name}" yet.` };

  return { scope: { subjects, focusTag: null, cross: null } };
}

// Practice: what the student chose in the topic box.
//   subtopicIds  chapters (one chapter, a topic, a whole subject ...)
//   subjects     whole subjects
//   focusTag     with exactly one chapter: a part of it ("cube")
//   crossTopic   { subject, tag }: a topic across chapters ("battles")
// levelBySubject (optional): from the student's chosen exam, see
// levelsForExamPattern. Subjects not in it use `level`.
export function buildPracticeScope({ subtopicIds, subjects, focusTag, crossTopic, level, levelBySubject, meta }) {
  const levelFor = (subject) => levelBySubject?.get(subject) ?? level;
  const atLevel = (c) => (c.levels || []).includes(levelFor(c.subject));

  const topic = crossTopic
    ? meta.crossTopics.find(t => t.subject === crossTopic.subject && t.tag === crossTopic.tag)
    : null;

  const chosen = new Map();
  if (topic) {
    for (const c of topic.chapters) chosen.set(c.id, c);
  } else {
    for (const id of subtopicIds) {
      const c = meta.taxById.get(id);
      if (c) chosen.set(c.id, c);
    }
    for (const s of subjects) {
      for (const c of meta.taxBySubject.get(s) || []) if (atLevel(c)) chosen.set(c.id, c);
    }
  }
  if (!chosen.size) return { error: "No valid chapter selected." };

  // "Mathematics" for an SSC student must not bring in chapters that exist only
  // for the higher level (calculus, matrices ...). Someone who asks for just
  // such a chapter still gets it, at the level it has.
  let chapters = [...chosen.values()];
  const fitting = chapters.filter(atLevel);
  if (fitting.length) chapters = fitting;

  const bySubject = new Map();
  for (const chapter of chapters) {
    if (!bySubject.has(chapter.subject)) bySubject.set(chapter.subject, []);
    bySubject.get(chapter.subject).push({ chapter, level: chapterLevel(chapter, levelFor(chapter.subject)) });
  }

  const only = chapters.length === 1 ? chapters[0] : null;
  return {
    scope: {
      // Several subjects ("science"): each counts by its number of chapters.
      subjects: [...bySubject].map(([subject, list]) => ({ subject, weight: list.length, chapters: list })),
      focusTag: !topic && only && (meta.ownTags.get(only.id) || []).includes(focusTag) ? focusTag : null,
      cross: topic ? { tag: topic.tag, label: topic.label } : null
    }
  };
}

// Practice tests (Topic Wise / Customized / BrainFeed) can name the exam the
// student is preparing for. Each subject then gets the level that exam's
// syllabus uses for it (any section; the higher one if two sections differ).
// Returns null when no exam is given or the exam has no syllabus rows yet —
// the caller then falls back to level 1.
export function levelsForExamPattern(examPatternId, meta) {
  if (!UUID_RE.test(String(examPatternId || ''))) return null;
  const levels = new Map();
  const prefix = `${examPatternId}:`;
  for (const [key, rows] of meta.syllabusBySection) {
    if (!key.startsWith(prefix)) continue;
    for (const r of rows) {
      const lvl = Number(r.level) === 2 ? 2 : 1;
      levels.set(r.subject, Math.max(levels.get(r.subject) || 1, lvl));
    }
  }
  return levels.size ? levels : null;
}
