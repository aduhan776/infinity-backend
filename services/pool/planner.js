import { supabase } from '../../lib/supabase.js';
import { getExamPatternIndex } from '../examPatterns.js';
import { NEUX_PER_BRAINFEED_SESSION, NEUX_PER_OBJECTIVE_QUESTION, NEUX_PER_SUBJECTIVE_QUESTION, getNeuxBalance } from '../neux.js';
import { UUID_RE } from '../textUtils.js';
import { fallbackSyllabusForSection, shuffleInPlace } from './meta.js';

// ----------------------------------------------------------------------
// Allocation helpers
// ----------------------------------------------------------------------

// Splits `total` across items by weight (largest remainder, random tie-break).
function splitByWeight(total, items) {
  const result = new Map(items.map(i => [i.key, 0]));
  const weightSum = items.reduce((s, i) => s + i.weight, 0);
  if (total <= 0 || weightSum <= 0) return result;

  const parts = items.map(i => {
    const exact = (total * i.weight) / weightSum;
    return { key: i.key, base: Math.floor(exact), frac: exact - Math.floor(exact), tie: Math.random() };
  });
  let left = total - parts.reduce((s, p) => s + p.base, 0);
  parts.sort((a, b) => (b.frac - a.frac) || (a.tie - b.tie));
  for (const p of parts) {
    result.set(p.key, p.base + (left > 0 ? 1 : 0));
    if (left > 0) left--;
  }
  return result;
}

// Least-seen chapters first; within the same "seen" count, chapters are
// interleaved topic by topic (random order) so a test is spread out.
function orderChapters(chapters, seenMap) {
  const bySeen = new Map();
  for (const c of chapters) {
    const seen = seenMap.get(c.id) || 0;
    if (!bySeen.has(seen)) bySeen.set(seen, []);
    bySeen.get(seen).push(c);
  }
  const ordered = [];
  for (const seen of [...bySeen.keys()].sort((a, b) => a - b)) {
    const byTopic = new Map();
    for (const c of bySeen.get(seen)) {
      if (!byTopic.has(c.topic)) byTopic.set(c.topic, []);
      byTopic.get(c.topic).push(c);
    }
    const buckets = shuffleInPlace([...byTopic.values()].map(b => shuffleInPlace(b)));
    let added = true;
    while (added) {
      added = false;
      for (const b of buckets) {
        if (b.length) { ordered.push(b.shift()); added = true; }
      }
    }
  }
  return ordered;
}

// Gives n questions to chapters in order (one each, then a second round...).
function allocateToChapters(chapters, n, seenMap) {
  const ordered = orderChapters(chapters, seenMap);
  const counts = new Map();
  for (let i = 0; i < n && ordered.length; i++) {
    const c = ordered[i % ordered.length];
    counts.set(c.id, (counts.get(c.id) || 0) + 1);
  }
  return ordered.filter(c => counts.has(c.id)).map(c => ({ chapter: c, n: counts.get(c.id) }));
}

// How many questions the student has attempted per chapter. Questions already
// served earlier in THIS build (excludeIds) count as seen too, so batch 2 of
// a long paper doesn't go back to the same chapters as batch 1.
export async function loadSeenMap(studentId, chapterIds, excludeIds) {
  const seenMap = new Map();
  if (!chapterIds.length) return seenMap;

  const [seenRes, servedRes] = await Promise.all([
    supabase.rpc('user_subtopic_seen', { p_student: studentId, p_subtopic_ids: chapterIds }),
    excludeIds.length
      ? supabase.from('question_pool').select('subtopic_id').in('id', excludeIds)
      : Promise.resolve({ data: [], error: null })
  ]);
  if (seenRes.error) throw seenRes.error;
  if (servedRes.error) throw servedRes.error;

  for (const r of seenRes.data || []) seenMap.set(r.subtopic_id, r.seen);
  for (const r of servedRes.data || []) {
    if (r.subtopic_id) seenMap.set(r.subtopic_id, (seenMap.get(r.subtopic_id) || 0) + 1);
  }
  return seenMap;
}

// ----------------------------------------------------------------------
// Plan builders
// ----------------------------------------------------------------------

function chapterLevel(chapter, wantedLevel) {
  const levels = Array.isArray(chapter.levels) ? chapter.levels : [1];
  return levels.includes(wantedLevel) ? wantedLevel : Math.min(...levels);
}

// Mock: one section of an exam pattern.
export async function buildMockGroups({ examPatternId, sectionKey, count, meta }) {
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
  const usable = syllabus
    .map(r => {
      const level = Number(r.level) === 2 ? 2 : 1;
      const excluded = new Set(r.exclude_subtopics || []);
      const chapters = (meta.taxBySubject.get(r.subject) || [])
        .filter(c => (c.levels || []).includes(level) && !excluded.has(c.id));
      return { subject: r.subject, weight: Number(r.weight) || 1, level, chapters };
    })
    .filter(g => g.chapters.length);
  if (!usable.length) return { notAvailable: true, error: `Practice is not available for "${section.name}" yet.` };

  const split = splitByWeight(count, usable.map(g => ({ key: g.subject, weight: g.weight })));
  return {
    groups: usable.map(g => ({ ...g, n: split.get(g.subject) || 0 })).filter(g => g.n > 0)
  };
}

// Practice: chapter ids and/or whole subjects chosen by the student.
// levelBySubject (optional): from the student's chosen exam, see
// levelsForExamPattern. Subjects not in it use `level`.
export function buildPracticeGroups({ subtopicIds, subjects, level, levelBySubject, count, meta }) {
  const levelFor = (subject) => levelBySubject?.get(subject) ?? level;
  const chosen = new Map();
  for (const id of subtopicIds) {
    const c = meta.taxById.get(id);
    if (c) chosen.set(c.id, c);
  }
  for (const s of subjects) {
    for (const c of meta.taxBySubject.get(s) || []) {
      if ((c.levels || []).includes(levelFor(s))) chosen.set(c.id, c);
    }
  }
  if (!chosen.size) return { error: "No valid chapter selected." };

  // One group; every chosen chapter counts equally.
  return {
    groups: [{ subject: null, level, levelBySubject, chapters: [...chosen.values()], n: count }]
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

export function groupsToPlan(groups, seenMap) {
  const plan = [];
  for (const g of groups) {
    for (const { chapter, n } of allocateToChapters(g.chapters, g.n, seenMap)) {
      plan.push({
        key: `c${chapter.id}`,
        chapter,
        direct: null,
        subject: chapter.subject,
        level: chapterLevel(chapter, g.levelBySubject?.get(chapter.subject) ?? g.level),
        n
      });
    }
  }
  // A chapter can appear in two groups only in theory; merge to be safe.
  const merged = new Map();
  for (const e of plan) {
    if (merged.has(e.key)) merged.get(e.key).n += e.n;
    else merged.set(e.key, e);
  }
  return [...merged.values()];
}

// Same credit rule as build-test.
export async function checkCreditGate(studentId, origin, count, qType) {
  const available = await getNeuxBalance(studentId);

  if (origin === 'brainfeed') {
    const required = NEUX_PER_BRAINFEED_SESSION;
    if (available < required) {
      return { success: false, insufficientCredits: true, feature: 'brainfeed', available, required, error: `You need ${required} NEUX for a BrainFeed session — you have ${available}.` };
    }
    return null;
  }
  const required = count * (qType === 'Subjective' ? NEUX_PER_SUBJECTIVE_QUESTION : NEUX_PER_OBJECTIVE_QUESTION);
  if (available < required) {
    return { success: false, insufficientCredits: true, feature: 'ai_labs', available, required, error: `You need ${required} NEUX for this AI Labs test — you have ${available}.` };
  }
  return null;
}
