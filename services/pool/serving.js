import { supabase } from '../../lib/supabase.js';
import { generateAndSave } from './generator.js';
import { nameTag } from './meta.js';
import { fillRoom, shareOut, shareOutWithRoom } from './shares.js';

// ======================================================================
// 🧭 QUESTION ENGINE v2 — serving (28 Dec 2026)
// ----------------------------------------------------------------------
// One engine for Standard Mock, Customized Test, Topic Wise and BrainFeed.
// planner.js says which chapters a request may use (its "scope"); this file
// decides how many questions come from where, and fetches them.
//
// 1. EQUAL SHARES (rules in shares.js)
//      subject  mock: the exam's weights; practice: by number of chapters
//      topic    by its number of chapters
//      chapter  the same for every chapter of a topic
//      tag      the same for every own tag of a chapter
//    What cannot be split evenly, and every paper too small to cover
//    everything, goes to the topic / chapter / tag this student has
//    attempted least.
// 2. WHICH QUESTION inside a tag: never attempted by the student, main before
//    reserve, least served first (pick_pool_questions_v2 in the database).
// 3. RUNNING SHORT (the student has done a chapter's questions) — the nearest
//    thing first, Gemini last:
//      other tags of the same chapter
//      questions of this chapter that sit in another one (named by a tag)
//      other chapters of the same topic, if the student's choice covers them
//      Gemini, told which chapter and tag to write for
//      questions the student got wrong before (revision)
//    One tag asked for ("cube"): the tag, the rest of its chapter, then on as
//    above. A topic across chapters ("battles"): only questions of that
//    topic, from any chapter that has them, then Gemini.
//    A chapter whose pool is not filled yet (under 50 questions) goes to
//    Gemini before its neighbours: otherwise the one filled chapter of a
//    topic would have to give the share of all the empty ones.
//
// Current Affairs (subjects.pool_enabled = false) always comes fresh from
// Gemini and is never served from the pool.
// ======================================================================

const OTHER = Symbol('questions without an own tag of the chapter');
const FILLED = 50; // questions per chapter + level, the target of Pool Import

const shortOf = (s) => Math.max(0, s.want - s.got);
const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);

function groupBy(list, keyOf) {
  const map = new Map();
  for (const x of list) {
    const k = keyOf(x);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(x);
  }
  return map;
}

// One object per chapter of the scope, with this student's numbers per tag.
async function loadChapters({ studentId, scope, qType, excludeIds, meta }) {
  const chapters = [];
  for (const s of scope.subjects) {
    for (const { chapter, level } of s.chapters) {
      const ownTags = meta.ownTags.get(chapter.id) || [];
      chapters.push({
        id: chapter.id, chapter, level,
        subject: chapter.subject,
        topic: `${chapter.subject}|${chapter.topic}`,
        poolable: meta.subjects.get(chapter.subject)?.pool_enabled !== false,
        ownTags,
        tags: new Map([...ownTags, OTHER].map(t => [t, { unseen: 0, seen: 0, given: 0, total: 0 }])),
        unseen: 0, seen: 0, given: 0, total: 0,
        stock: 0, // active questions at the level this student gets
        want: 0, got: 0
      });
    }
  }

  const { data, error } = await supabase.rpc('pool_scope_stats', {
    p_student: studentId,
    p_subtopic_ids: chapters.map(c => c.id),
    p_type: qType,
    p_exclude: excludeIds,
    p_tag: scope.cross?.tag ?? null
  });
  if (error) throw error;

  const byId = new Map(chapters.map(c => [c.id, c]));
  for (const [id, level, tag, unseen, seen, given, total] of data || []) {
    const c = byId.get(id);
    if (!c) continue;
    const t = c.tags.get(c.tags.has(tag) ? tag : OTHER);
    // What the student did, and what the paper has, counts at any level.
    for (const x of [c, t]) {
      x.seen += seen;
      x.given += given;
      x.total += total;
      if (level === c.level && c.poolable) x.unseen += unseen;
    }
    if (level === c.level) c.stock += total;
  }
  return { chapters, byId };
}

// 1. Subject -> topic -> chapter: how many each chapter should give.
function setWants(scope, chapters, count) {
  const bySubject = groupBy(chapters, c => c.subject);
  const node = (key, weight, list) => ({ key, weight, given: sum(list, c => c.given), seen: sum(list, c => c.seen) });

  const perSubject = shareOut(count, scope.subjects.map(s => node(s.subject, s.weight, bySubject.get(s.subject) || [])));
  for (const [subject, list] of bySubject) {
    const byTopic = groupBy(list, c => c.topic);
    const perTopic = shareOut(perSubject.get(subject) || 0, [...byTopic].map(([topic, cs]) => node(topic, cs.length, cs)));
    for (const [topic, cs] of byTopic) {
      const perChapter = shareOut(perTopic.get(topic) || 0, cs.map(c => node(c.id, 1, [c])));
      for (const c of cs) c.want = perChapter.get(c.id) || 0;
    }
  }
}

// n questions of one chapter -> picks per tag. Own tags share equally; a tag
// that runs out passes its part to the others. Questions without an own tag
// (old Gemini ones) are only used once the own tags are empty.
function tagPicks(c, n) {
  const nodes = c.ownTags.map(tag => {
    const t = c.tags.get(tag);
    return { key: tag, weight: 1, given: t.given, seen: t.seen, room: t.unseen };
  });
  const { take, left } = shareOutWithRoom(n, nodes);
  const picks = [...take].filter(([, k]) => k > 0).map(([tag, k]) => ({ chapter: c, mode: 'first', tag, n: k }));
  const rest = Math.min(nodes.length ? left : n, c.tags.get(OTHER).unseen);
  if (rest > 0) picks.push({ chapter: c, mode: 'other', not_tags: c.ownTags, n: rest });
  return picks;
}

// The shared engine: `count` questions for one request.
// Returns { rows, generationFailed }; each row has _source: pool | generated | repeat.
export async function serveQuestions({ studentId, scope, count, qType, excludeIds, origin, meta }) {
  const { chapters, byId } = await loadChapters({ studentId, scope, qType, excludeIds, meta });
  const { cross, focusTag } = scope;
  const rows = [];
  const tally = { own: 0, nearby: 0, gemini: 0, revision: 0 };

  // Fetches picks ([{ chapter, ids?, level?, mode, tag, not_tags, n }]) and
  // keeps the chapters' numbers up to date. Returns how many each pick got.
  const fetchPicks = async (picks, { allowWrong = false } = {}) => {
    const wanted = picks.filter(p => p.n > 0);
    if (!wanted.length) return [];
    const { data, error } = await supabase.rpc('pick_pool_questions_v2', {
      p_student: studentId,
      p_alloc: wanted.map((p, i) => ({
        key: String(i),
        ids: p.ids || [p.chapter.id],
        level: p.level ?? p.chapter.level,
        n: p.n,
        mode: p.mode,
        tag: p.tag ?? null,
        not_tags: p.not_tags || []
      })),
      p_type: qType,
      p_exclude: [...excludeIds, ...rows.map(r => r.id)],
      p_allow_wrong: allowWrong
    });
    if (error) throw error;

    const got = wanted.map(() => 0);
    for (const { entry, is_repeat, ...row } of data || []) {
      got[Number(entry)]++;
      rows.push({ ...row, _source: is_repeat ? 'repeat' : 'pool' });
      const c = byId.get(row.subtopic_id);
      if (!c || is_repeat) continue;
      const firstTag = row.tags?.[0];
      for (const x of [c, c.tags.get(c.tags.has(firstTag) ? firstTag : OTHER)]) {
        x.unseen = Math.max(0, x.unseen - 1);
        x.given++;
      }
    }
    return wanted.map((p, i) => ({ ...p, got: got[i] }));
  };

  // Fetches n[i] questions from chapter i, shared over its tags.
  const fetchFromChapters = (list) => fetchPicks(list.flatMap(({ chapter, n }) => (
    n <= 0 ? [] : cross ? [{ chapter, mode: 'any', tag: cross.tag, n }] : tagPicks(chapter, n)
  )));

  // k questions found elsewhere stand in for chapters that are short.
  const coverShort = (list, k) => {
    for (const c of [...list].sort((a, b) => shortOf(b) - shortOf(a))) {
      const part = Math.min(k, shortOf(c));
      c.got += part;
      k -= part;
    }
  };

  // --- One tag asked for: that tag first, then the rest of its chapter. ---
  if (focusTag) {
    const [c] = chapters;
    c.want = count;
    for (const p of await fetchPicks([{ chapter: c, mode: 'any', tag: focusTag, n: c.poolable ? count : 0 }])) {
      c.got += p.got;
      tally.own += p.got;
    }
  } else {
    setWants(scope, chapters, count);
  }

  // --- Each chapter's own questions. ---
  for (const p of await fetchFromChapters(chapters.map(chapter => ({ chapter, n: Math.min(shortOf(chapter), chapter.unseen) })))) {
    p.chapter.got += p.got;
    tally.own += p.got;
  }

  // --- Questions of a short chapter that sit in another chapter. ---
  if (!cross) {
    const borrow = chapters
      .filter(c => c.poolable && shortOf(c) > 0 && meta.borrowFrom.has(c.id))
      .map(c => ({ chapter: c, ids: meta.borrowFrom.get(c.id), mode: 'any', tag: nameTag(c.chapter), n: shortOf(c) }));
    for (const p of await fetchPicks(borrow)) {
      p.chapter.got += p.got;
      tally.nearby += p.got;
    }
  }

  // --- Other chapters of the same topic (for a topic across chapters: then
  //     every other chapter that has it). Never outside the student's choice. ---
  const poolable = chapters.filter(c => c.poolable);
  const askNeighbours = async (needy) => {
    const circles = [[...groupBy(poolable, c => c.topic).values()], ...(cross ? [[poolable]] : [])];
    for (const groups of circles) {
      const extra = [];
      for (const group of groups) {
        const short = group.filter(needy);
        const missing = sum(short, shortOf);
        if (!missing) continue;
        const { take } = fillRoom(missing, group.map(c => ({ key: c.id, weight: 1, given: c.given, seen: c.seen, room: c.unseen })));
        for (const c of group) if (take.get(c.id)) extra.push({ chapter: c, n: take.get(c.id), short });
      }
      const shortBy = new Map(extra.map(x => [x.chapter.id, x.short]));
      for (const p of await fetchFromChapters(extra)) {
        coverShort(shortBy.get(p.chapter.id), p.got);
        tally.nearby += p.got;
      }
    }
  };
  await askNeighbours(c => cross || c.stock >= FILLED);

  // --- Gemini writes what is still missing. ---
  let generationFailed = false;
  const orders = geminiOrders({ chapters, cross, focusTag });
  if (orders.length) {
    const made = await generateAndSave({ entries: orders, qType, meta, origin });
    generationFailed = made.failed;
    const orderByKey = new Map(orders.map(o => [o.key, o]));
    for (const { _key, ...row } of made.rows) {
      rows.push({ ...row, _source: 'generated' });
      orderByKey.get(_key).state.got++;
      tally.gemini++;
    }
  }

  // --- Gemini could not deliver everything: neighbours after all. ---
  if (orders.length) await askNeighbours(() => true);

  // --- Still short: questions the student got wrong, for revision. ---
  if (poolable.some(c => shortOf(c) > 0)) {
    const tag = cross?.tag ?? focusTag ?? null;
    const mode = cross ? 'any' : focusTag ? 'prefer' : 'all';
    const first = poolable.filter(c => shortOf(c) > 0).map(chapter => ({ chapter, mode, tag, n: shortOf(chapter) }));
    for (const p of await fetchPicks(first, { allowWrong: true })) {
      p.chapter.got += p.got;
      tally.revision += p.got;
    }
    const groups = cross ? [poolable] : [...groupBy(poolable, c => c.topic).values()];
    const wider = groups
      .filter(group => group.length > 1 && sum(group, shortOf) > 0)
      .flatMap(group => [...groupBy(group, c => c.level)].map(([level, list]) => (
        { group, ids: list.map(c => c.id), level, mode, tag, n: sum(group, shortOf) }
      )));
    for (const p of await fetchPicks(wider, { allowWrong: true })) {
      coverShort(p.group, p.got);
      tally.revision += p.got;
    }
  }

  const served = rows.slice(0, count); // never more than was paid for
  console.log(`🧭 Questions [${origin}] asked=${count} chapters=${chapters.length}${cross ? ` topic="${cross.tag}"` : ''}${focusTag ? ` tag="${focusTag}"` : ''} own=${tally.own} nearby=${tally.nearby} gemini=${tally.gemini} revision=${tally.revision} short=${count - served.length}`);
  return { rows: served, generationFailed };
}

// What Gemini is asked for: [{ key, state, chapter, level, need, tag, cross ... }]
// (see generateAndSave). Chapter and tag are always decided here, never by Gemini.
function geminiOrders({ chapters, cross, focusTag }) {
  const usable = chapters.filter(c => !c.chapter.saturated_at);
  const order = (state, need, tag, crossTopic = null) => ({
    key: `c${state.id}${tag ? `t${state.ownTags.indexOf(tag)}` : ''}`,
    state, chapter: state.chapter, direct: null,
    subject: state.subject, level: state.level, poolable: state.poolable,
    need, tag, cross: crossTopic
  });

  if (cross) {
    const missing = sum(usable, shortOf);
    if (!missing) return [];
    // Chapters rich in this topic get more of the new questions, and inside a
    // chapter the parts where the topic already comes up.
    const perChapter = shareOut(missing, usable.map(c => ({ key: c.id, weight: Math.max(1, c.total), given: c.given, seen: c.seen })));
    return usable.flatMap(c => {
      const n = perChapter.get(c.id);
      c.want = c.got + n; // the missing questions now belong to these chapters
      const parts = c.ownTags.filter(tag => c.tags.get(tag).total > 0);
      if (!parts.length) return n ? [order(c, n, null, cross)] : [];
      const perTag = shareOut(n, parts.map(tag => ({ key: tag, weight: c.tags.get(tag).total, given: 0, seen: 0 })));
      return parts.filter(tag => perTag.get(tag)).map(tag => order(c, perTag.get(tag), tag, cross));
    });
  }

  return usable.filter(c => shortOf(c) > 0).flatMap(c => {
    const need = shortOf(c);
    if (focusTag) return [order(c, need, focusTag)];
    if (!c.ownTags.length) return [order(c, need, null)];
    const perTag = shareOut(need, c.ownTags.map(tag => ({ key: tag, weight: 1, given: c.tags.get(tag).given, seen: c.tags.get(tag).seen })));
    return c.ownTags.filter(tag => perTag.get(tag)).map(tag => order(c, perTag.get(tag), tag));
  });
}
