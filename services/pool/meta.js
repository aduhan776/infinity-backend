import { supabase } from '../../lib/supabase.js';

const POOL_META_TTL_MS = 5 * 60 * 1000;

let poolMetaCache = { meta: null, loadedAt: 0, loading: null };

// subjects + taxonomy + exam_syllabus + cross_topics are small tables that
// change only when we edit them by hand, so they are cached for 5 minutes.
export async function getPoolMeta() {
  const isFresh = poolMetaCache.meta && (Date.now() - poolMetaCache.loadedAt < POOL_META_TTL_MS);
  if (isFresh) return poolMetaCache.meta;
  if (poolMetaCache.loading) return poolMetaCache.loading;

  poolMetaCache.loading = (async () => {
    try {
      const [subjectsRes, taxonomyRes, syllabusRes, crossRes] = await Promise.all([
        supabase.from('subjects').select('subject, subject_group, pool_enabled, question_language, sort_order'),
        supabase.from('taxonomy').select('id, subject_group, subject, topic, subtopic, levels, saturated_at, sort_order, focus_tags').range(0, 4999),
        supabase.from('exam_syllabus').select('exam_pattern_id, section_key, subject, weight, level, exclude_subtopics').range(0, 9999),
        supabase.from('cross_topics').select('subject, tag, label, aliases, own_in, sort_order').order('sort_order').range(0, 999)
      ]);
      if (subjectsRes.error) throw subjectsRes.error;
      if (taxonomyRes.error) throw taxonomyRes.error;
      if (syllabusRes.error) throw syllabusRes.error;
      // Without the topic list everything still works, only chapter by chapter.
      if (crossRes.error) console.warn("⚠️ cross_topics could not be read, topics across chapters are off:", crossRes.error.message);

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

      const meta = { subjects, taxonomy, taxById, taxBySubject, syllabusBySection, ...readTags(subjects, taxonomy, taxBySubject, crossRes.data || []) };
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

// ----------------------------------------------------------------------
// What the tags of a chapter (taxonomy.focus_tags) mean. Three kinds:
//   own tag         a part of the chapter ("cube" in 3D Mensuration). Every
//                   question has exactly one as its FIRST tag; a chapter's
//                   questions are shared out over these.
//   cross topic     runs across chapters ("battles"), listed in cross_topics
//   chapter's name  the question sits here but belongs to that other chapter
//                   ("emergency provisions" on a question of chapter 72)
// Returns:
//   ownTags     Map(chapter id -> [own tags])
//   borrowFrom  Map(chapter id -> [ids of chapters that hold questions of it])
//   crossTopics [{ subject, tag, label, aliases, chapters: [taxonomy rows] }]
// ----------------------------------------------------------------------
function readTags(subjects, taxonomy, taxBySubject, crossRows) {
  const crossOf = new Map(crossRows.map(r => [`${r.subject}|${r.tag}`, r]));
  const chapterByName = new Map(taxonomy.map(c => [`${c.subject}|${nameTag(c)}`, c]));
  const ownTags = new Map();
  const borrowFrom = new Map();

  for (const c of taxonomy) {
    const own = [];
    for (const tag of c.focus_tags || []) {
      const cross = crossOf.get(`${c.subject}|${tag}`);
      if (cross && !(cross.own_in || []).includes(c.id)) continue;
      const named = chapterByName.get(`${c.subject}|${tag}`);
      if (named && named.id !== c.id) {
        if (!borrowFrom.has(named.id)) borrowFrom.set(named.id, []);
        borrowFrom.get(named.id).push(c.id);
        continue;
      }
      own.push(tag);
    }
    ownTags.set(c.id, own);
  }
  warnUnlistedTopics(taxonomy, ownTags);

  const order = (r) => subjects.get(r.subject)?.sort_order ?? 99;
  const crossTopics = [...crossRows]
    .sort((a, b) => order(a) - order(b) || a.sort_order - b.sort_order)
    .map(r => ({
      subject: r.subject,
      tag: r.tag,
      label: r.label,
      aliases: r.aliases || [],
      chapters: (taxBySubject.get(r.subject) || []).filter(c => (c.focus_tags || []).includes(r.tag))
    }))
    .filter(t => t.chapters.length);

  return { ownTags, borrowFrom, crossTopics };
}

// A new topic across chapters needs a row in cross_topics; until then each
// chapter would treat it as one of its own parts. Said once per server start.
const warnedTags = new Set();
function warnUnlistedTopics(taxonomy, ownTags) {
  const uses = new Map();
  for (const c of taxonomy) {
    for (const tag of ownTags.get(c.id)) {
      const k = `${c.subject} > ${tag}`;
      uses.set(k, (uses.get(k) || 0) + 1);
    }
  }
  for (const [k, n] of uses) {
    if (n < 3 || warnedTags.has(k)) continue;
    warnedTags.add(k);
    console.warn(`⚠️ Tag "${k}" is in ${n} chapters but not in cross_topics — add a row if it is a topic across chapters.`);
  }
}

// The tag that names a whole chapter: its name in lower case.
export const nameTag = (chapter) => String(chapter.subtopic || '').toLowerCase();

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
