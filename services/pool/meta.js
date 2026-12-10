import { supabase } from '../../lib/supabase.js';

const POOL_META_TTL_MS = 5 * 60 * 1000;

let poolMetaCache = { meta: null, loadedAt: 0, loading: null };

// subjects + taxonomy + exam_syllabus are small tables that change only when
// we edit them by hand, so they are cached in memory for 5 minutes.
export async function getPoolMeta() {
  const isFresh = poolMetaCache.meta && (Date.now() - poolMetaCache.loadedAt < POOL_META_TTL_MS);
  if (isFresh) return poolMetaCache.meta;
  if (poolMetaCache.loading) return poolMetaCache.loading;

  poolMetaCache.loading = (async () => {
    try {
      const [subjectsRes, taxonomyRes, syllabusRes] = await Promise.all([
        supabase.from('subjects').select('subject, subject_group, pool_enabled, question_language, sort_order'),
        supabase.from('taxonomy').select('id, subject_group, subject, topic, subtopic, levels, saturated_at, sort_order, focus_tags').range(0, 4999),
        supabase.from('exam_syllabus').select('exam_pattern_id, section_key, subject, weight, level, exclude_subtopics').range(0, 9999)
      ]);
      if (subjectsRes.error) throw subjectsRes.error;
      if (taxonomyRes.error) throw taxonomyRes.error;
      if (syllabusRes.error) throw syllabusRes.error;

      const subjects = new Map((subjectsRes.data || []).map(s => [s.subject, s]));
      const taxonomy = taxonomyRes.data || [];
      const taxById = new Map(taxonomy.map(t => [t.id, t]));
      const taxBySubject = new Map();
      for (const t of taxonomy) {
        if (!taxBySubject.has(t.subject)) taxBySubject.set(t.subject, []);
        taxBySubject.get(t.subject).push(t);
      }
      const syllabusBySection = new Map();
      for (const r of syllabusRes.data || []) {
        const key = `${r.exam_pattern_id}:${r.section_key}`;
        if (!syllabusBySection.has(key)) syllabusBySection.set(key, []);
        syllabusBySection.get(key).push(r);
      }

      const meta = { subjects, taxonomy, taxById, taxBySubject, syllabusBySection };
      poolMetaCache = { meta, loadedAt: Date.now(), loading: null };
      return meta;
    } catch (err) {
      poolMetaCache.loading = null;
      if (poolMetaCache.meta) {
        console.warn("⚠️ Pool meta refresh failed — serving the cached copy:", err?.message || err);
        return poolMetaCache.meta;
      }
      throw err;
    }
  })();

  return poolMetaCache.loading;
}

// Drop the cached copy so the next request reloads it (used after an admin
// edits a chapter's focus tags, so the change shows up at once).
export function invalidatePoolMeta() {
  poolMetaCache = { meta: null, loadedAt: 0, loading: null };
}

// Same rule as the SQL function norm_alias: lowercase, trim, no spaces/hyphens.
export function normAlias(text) {
  return String(text || '').trim().toLowerCase().replace(/[\s-]+/g, '');
}

export function shuffleInPlace(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// ----------------------------------------------------------------------
// Whole-subject words ("polity", "itihas", "science", "gk" ...).
// Checked BEFORE chapter matching. Values are subject names, or the special
// marker '@GA' = every GK-GS subject + Physics/Chemistry/Biology.
// ----------------------------------------------------------------------
export const SUBJECT_SYNONYM_LIST = [
  [['history', 'itihas', 'इतिहास'], ['History']],
  [['art and culture', 'art & culture', 'art culture', 'kala aur sanskriti', 'kala sanskriti'], ['Art & Culture']],
  [['polity', 'indian polity', 'rajvyavastha', 'civics'], ['Polity']],
  [['geography', 'bhugol'], ['Geography']],
  [['economy', 'indian economy', 'economics', 'arthvyavastha'], ['Economy']],
  [['environment', 'environment and ecology', 'environment & ecology', 'ecology', 'evs', 'paryavaran'], ['Environment & Ecology']],
  [['physics', 'bhautiki'], ['Physics']],
  [['chemistry', 'rasayan'], ['Chemistry']],
  [['biology', 'bio', 'jeev vigyan'], ['Biology']],
  [['science', 'general science', 'vigyan', 'samanya vigyan'], ['Physics', 'Chemistry', 'Biology']],
  [['science and technology', 'science & technology', 's&t', 's and t', 'sci tech'], ['Science & Technology']],
  [['computer', 'computers', 'computer awareness', 'computer knowledge'], ['Computer Awareness']],
  [['maths', 'math', 'mathematics', 'quant', 'quantitative aptitude', 'ganit', 'elementary maths', 'elementary mathematics'], ['Mathematics']],
  [['reasoning', 'general intelligence', 'general intelligence and reasoning', 'gi', 'tarkshakti', 'logical reasoning'], ['Reasoning']],
  [['english', 'english language', 'angrezi'], ['English']],
  [['hindi', 'hindi language', 'हिंदी', 'हिन्दी'], ['Hindi']],
  [['static gk', 'static general knowledge', 'samanya gyan'], ['Static GK']],
  [['current affairs', 'current affair', 'samsamayiki'], ['Current Affairs']],
  [['gk', 'general knowledge', 'general awareness', 'ga', 'gk gs', 'gkgs', 'general studies', 'gs'], ['@GA']]
];
const SUBJECT_SYNONYMS = new Map();
for (const [words, subjects] of SUBJECT_SYNONYM_LIST) {
  for (const w of words) SUBJECT_SYNONYMS.set(normAlias(w), subjects);
}

export function gaSubjects(meta) {
  return [...meta.subjects.values()]
    .filter(s => s.subject_group === 'GK-GS' || ['Physics', 'Chemistry', 'Biology'].includes(s.subject))
    .sort((a, b) => a.sort_order - b.sort_order)
    .map(s => s.subject);
}

export function subjectsForSynonym(text, meta) {
  const hit = SUBJECT_SYNONYMS.get(normAlias(text));
  if (!hit) return null;
  const list = hit[0] === '@GA' ? gaSubjects(meta) : hit;
  return list.filter(s => meta.subjects.has(s));
}

// Weight template used for GK/GA sections of exams that have no
// exam_syllabus rows yet (AI-made patterns). Same as the SSC GA template.
const DEFAULT_GA_WEIGHTS = [
  ['History', 3], ['Art & Culture', 2], ['Polity', 3], ['Geography', 3], ['Economy', 2],
  ['Physics', 2], ['Chemistry', 2], ['Biology', 2], ['Environment & Ecology', 1],
  ['Science & Technology', 1], ['Static GK', 2], ['Current Affairs', 2]
];

// A section without exam_syllabus rows (exam not hand-verified yet) falls
// back to its legacy category tag, then to its name. Level 1 by default.
export function fallbackSyllabusForSection(section, meta) {
  const tag = String(section.pool_subject || '').toUpperCase().trim();
  const fromList = (pairs) => pairs.filter(([s]) => meta.subjects.has(s)).map(([subject, weight]) => ({ subject, weight, level: 1, exclude_subtopics: [] }));

  if (tag === 'GK' || tag === 'GENERAL AWARENESS' || tag === 'GENERAL KNOWLEDGE') return fromList(DEFAULT_GA_WEIGHTS);
  if (tag === 'MATHS') return fromList([['Mathematics', 1]]);
  if (tag === 'REASONING') return fromList([['Reasoning', 1]]);
  if (tag === 'ENGLISH') return fromList([['English', 1]]);
  if (tag === 'COMPUTER') return fromList([['Computer Awareness', 1]]);

  for (const candidate of [tag, section.name]) {
    const subjects = candidate ? subjectsForSynonym(candidate, meta) : null;
    if (subjects && subjects.length) {
      if (subjects.length > 3) return fromList(DEFAULT_GA_WEIGHTS);
      return fromList(subjects.map(s => [s, 1]));
    }
  }
  return [];
}
