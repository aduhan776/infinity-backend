import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { getPoolMeta, invalidatePoolMeta } from '../services/pool/meta.js';
import { UUID_RE, applyLatexSafetyNet, isSimilarEnough, questionWordSet, wordSetSimilarity } from '../services/textUtils.js';

// ======================================================================
// 🗂️ ADMIN — POOL IMPORT + GEMINI REVIEW (Step 6, Pool Import tool)
// ----------------------------------------------------------------------
// Every route: login (requireAuth) + profiles.is_admin read from the DB
// (requireAdmin). The admin's own Gemini key never reaches this server:
// extraction from text / PDF / photo happens in the admin's browser, and
// only the finished question JSON comes here.
//
//   GET  /api/admin/pool/counts   per chapter + level: main / reserve /
//                                 Gemini waiting for review / inactive
//   POST /api/admin/pool/check    preview: errors, warnings, duplicates and
//                                 which questions would land in main vs
//                                 reserve. Saves nothing.
//   POST /api/admin/pool/import   same checks again, then saves the clean
//                                 questions (admin_import_questions: main
//                                 up to 50 per chapter + level, the rest
//                                 reserve, one import per chapter at a time)
//   GET  /api/admin/pool/review   Gemini-made questions no admin has checked
//   POST /api/admin/pool/review   approve / edit / remove one of them
//   POST /api/admin/pool/focus-tags  set a chapter's focus-tag list (set it
//                                 BEFORE importing that chapter: tags are
//                                 only added to questions at import)
//
// Question shape sent by the frontend:
//   { question, options: [4 strings], correctOptionIndex (0-3),
//     explanation?, tags?: [strings from the chapter's focus_tags],
//     ref?: the page's own id for this question,
//     decisions?: { "<match key>": "both" | "new" } }
//
// Duplicates (22 Dec 2026) — compared only inside the question's own chapter:
//   status 'skip'    exactly the same question (text, options, answer) is
//                    already there -> never saved, the page can show it
//   status 'decide'  85%+ of the words match -> not saved until the admin has
//                    decided every match: "both" = keep both, "new" = the new
//                    one replaces the old one (keeping only the old one = the
//                    page simply does not send the new question)
//   status 'error'   something is wrong with the question itself
//   status 'ok'      will be saved
// Many chapters in one file: the page sends one check / import per chapter.
// ======================================================================

const router = Router();

const MAIN_TARGET = 50;           // main questions per chapter + level
const MAX_IMPORT_BATCH = 200;     // questions per check/import request (one chapter + level)
const MAX_MATCHES_SHOWN = 5;      // similar questions returned per question
const REVIEW_PAGE_SIZE = 20;
const MAX_QUESTION_CHARS = 4000;
const MAX_OPTION_CHARS = 1000;
const MAX_EXPLANATION_CHARS = 6000;

const adminRate = createPerMinuteRateLimit('admin-pool', 150);
const guard = [requireAuth, requireAdmin, adminRate];

// Plain-language reasons the import page can show as they are.
const REASONS = {
  question_missing: 'Question text missing or too short',
  options_not_4: 'Needs exactly 4 non-empty options',
  answer_missing: 'Correct answer missing',
  too_long: 'Text too long',
  duplicate_exact: 'Exactly the same question is already there',
  duplicate_similar: 'Very similar to another question — needs your decision',
  no_explanation: 'No explanation',
  same_options: 'Two options have the same text',
  unknown_tags: 'Some tags are not in this chapter\'s list and will be dropped'
};

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
}

// Normalises one incoming question and lists what is wrong with it.
// errors   -> question is NOT saved
// warnings -> saved, but the admin should look
// extraTags: tags the page will save for this chapter just before importing.
function inspectQuestion(raw, chapter, extraTags = []) {
  const rawIndex = raw?.correctOptionIndex ?? raw?.correct ?? null;
  const parsedIndex = rawIndex === null || rawIndex === '' ? NaN : Number(rawIndex);
  let q = {
    question: cleanText(raw?.question),
    options: Array.isArray(raw?.options) ? raw.options.map(cleanText) : [],
    correctOptionIndex: Number.isInteger(parsedIndex) ? parsedIndex : null,
    explanation: cleanText(raw?.explanation),
    tags: Array.isArray(raw?.tags)
      ? [...new Set(raw.tags.map(t => cleanText(String(t)).toLowerCase()).filter(Boolean))]
      : []
  };
  q = applyLatexSafetyNet(q);

  const errors = [];
  const warnings = [];
  if (q.question.length < 5) errors.push('question_missing');
  if (q.options.length !== 4 || q.options.some(o => !o)) errors.push('options_not_4');
  if (q.correctOptionIndex === null || q.correctOptionIndex < 0 || q.correctOptionIndex > 3) errors.push('answer_missing');
  if (q.question.length > MAX_QUESTION_CHARS
      || q.options.some(o => o.length > MAX_OPTION_CHARS)
      || q.explanation.length > MAX_EXPLANATION_CHARS) errors.push('too_long');

  if (!q.explanation) warnings.push('no_explanation');
  if (new Set(q.options.map(o => o.toLowerCase())).size < q.options.length) warnings.push('same_options');
  const allowed = new Set([...(chapter.focus_tags || []), ...extraTags].map(t => t.toLowerCase()));
  const goodTags = q.tags.filter(t => allowed.has(t));
  if (goodTags.length < q.tags.length) warnings.push('unknown_tags');
  q.tags = goodTags;

  return { q, errors, warnings };
}

// Checks chapter + level and returns the taxonomy row, or an error message.
async function resolveChapter(subtopicId, level) {
  const meta = await getPoolMeta();
  const chapter = meta.taxById.get(Number(subtopicId));
  if (!chapter) return { error: 'Chapter not found.' };
  const lvl = Number(level);
  if (!(lvl === 1 || lvl === 2) || !chapter.levels.includes(lvl)) {
    return { error: `This chapter is not used at level ${level}.` };
  }
  if (meta.subjects.get(chapter.subject)?.pool_enabled === false) {
    return { error: `${chapter.subject} questions are always generated fresh and are not stored in the pool.` };
  }
  return { chapter, level: lvl };
}

// Every question already stored for this chapter (all levels, tiers and
// active states) — the duplicate check compares against all of them.
async function loadChapterQuestions(subtopicId) {
  const { data, error } = await supabase
    .from('question_pool')
    .select('id, level, tier, is_active, attempt_users, question_text, options, correct_option_index, explanation, tags')
    .eq('subtopic_id', subtopicId)
    .eq('type', 'Objective')
    .limit(10000);
  if (error) throw error;
  return data || [];
}

async function mainCount(subtopicId, level) {
  const { count, error } = await supabase
    .from('question_pool')
    .select('id', { count: 'exact', head: true })
    .eq('subtopic_id', subtopicId)
    .eq('level', level)
    .eq('type', 'Objective')
    .eq('tier', 'main')
    .eq('is_active', true);
  if (error) throw error;
  return count || 0;
}

// Identical text, same set of options and same correct option (spacing and
// option order do not matter). A different answer is NOT identical: the admin
// has to see that pair.
const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
function exactKey(question, options, correctIndex) {
  const opts = (Array.isArray(options) ? options : []).map(squash);
  return JSON.stringify([squash(question), [...opts].sort(), opts[correctIndex] ?? null]);
}

// Runs every check on a batch. Returns one result per input question, in order.
async function analyseBatch(chapter, questions, extraTags = []) {
  const existing = (await loadChapterQuestions(chapter.id)).map(row => ({
    key: `pool:${row.id}`,
    source: 'pool',
    id: row.id,
    level: row.level,
    tier: row.tier,
    active: row.is_active,
    attemptedBy: row.attempt_users,
    question: {
      question: row.question_text, options: row.options || [], correctOptionIndex: row.correct_option_index,
      explanation: row.explanation || '', tags: row.tags || []
    }
  }));
  const candidates = existing.map(entry => ({
    entry,
    words: questionWordSet(entry.question.question, entry.question.options),
    exact: exactKey(entry.question.question, entry.question.options, entry.question.correctOptionIndex)
  }));

  return questions.map((raw, index) => {
    const { q, errors, warnings } = inspectQuestion(raw, chapter, extraTags);
    const ref = String(raw?.ref ?? `i${index}`).slice(0, 80);
    const base = { index, ref, warnings, question: q, matches: [], replaceIds: [] };
    if (errors.length) return { ...base, status: 'error', errors };

    const words = questionWordSet(q.question, q.options);
    const exact = exactKey(q.question, q.options, q.correctOptionIndex);
    const same = candidates.find(c => c.exact === exact);
    if (same) return { ...base, status: 'skip', errors: ['duplicate_exact'], matches: [{ ...same.entry, percent: 100 }] };

    const similar = candidates
      .map(c => ({ entry: c.entry, ratio: wordSetSimilarity(words, c.words) }))
      .filter(c => isSimilarEnough(c.ratio))
      .sort((x, y) => y.ratio - x.ratio);

    // Later questions of this batch are compared with this one too.
    candidates.push({ entry: { key: `file:${ref}`, source: 'file', ref, index, question: q }, words, exact });

    // Only matches found here count, so a decision can never touch any other question.
    const decisions = raw?.decisions && typeof raw.decisions === 'object' ? raw.decisions : {};
    const choice = (entry) => {
      const c = Object.hasOwn(decisions, entry.key) ? decisions[entry.key] : null;
      return c === 'both' || (c === 'new' && entry.source === 'pool') ? c : null;
    };
    const open = similar.filter(c => !choice(c.entry));
    return {
      ...base,
      status: open.length ? 'decide' : 'ok',
      errors: open.length ? ['duplicate_similar'] : [],
      // Undecided first, so they are never cut off by the limit.
      matches: [...open, ...similar.filter(c => choice(c.entry))]
        .slice(0, MAX_MATCHES_SHOWN)
        .map(c => ({ ...c.entry, percent: Math.min(99, Math.round(c.ratio * 100)), decision: choice(c.entry) })),
      replaceIds: similar.filter(c => choice(c.entry) === 'new').map(c => c.entry.id)
    };
  });
}

function cleanFocusTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : [])
    .map(t => String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean))];
}

function readBatchBody(body) {
  const { subtopicId, level, questions, focusTags, originNote } = body || {};
  if (!Number.isInteger(Number(subtopicId))) return { error: 'subtopicId is required.' };
  if (!Array.isArray(questions) || questions.length === 0) return { error: 'No questions sent.' };
  if (questions.length > MAX_IMPORT_BATCH) return { error: `Send at most ${MAX_IMPORT_BATCH} questions at a time.` };
  return {
    subtopicId: Number(subtopicId), level, questions,
    focusTags: cleanFocusTags(focusTags),
    originNote: /^[a-z0-9_]{3,40}$/.test(String(originNote || '')) ? originNote : null
  };
}

const describe = (codes) => codes.map(c => ({ code: c, message: REASONS[c] || c }));

// ----------------------------------------------------------------------
router.get('/api/admin/pool/counts', ...guard, async (req, res) => {
  try {
    const subject = typeof req.query.subject === 'string' && req.query.subject.trim() ? req.query.subject.trim() : null;
    const { data, error } = await supabase.rpc('admin_pool_counts', { p_subject: subject });
    if (error) throw error;
    res.json({ success: true, mainTarget: MAIN_TARGET, counts: data || [] });
  } catch (error) {
    console.error("❌ Admin pool counts error:", error);
    res.status(500).json({ success: false, error: "Could not load pool counts." });
  }
});

// ----------------------------------------------------------------------
router.post('/api/admin/pool/check', ...guard, async (req, res) => {
  try {
    const body = readBatchBody(req.body);
    if (body.error) return res.status(400).json({ success: false, error: body.error });
    const { chapter, level, error: chapterError } = await resolveChapter(body.subtopicId, body.level);
    if (chapterError) return res.status(400).json({ success: false, error: chapterError });

    const [results, currentMain] = await Promise.all([
      analyseBatch(chapter, body.questions, body.focusTags),
      mainCount(chapter.id, level)
    ]);

    // Where each clean question would land if imported now. Old main questions
    // that are being replaced free their place first.
    const replaced = new Map(results.filter(r => r.status === 'ok')
      .flatMap(r => r.matches.filter(m => m.decision === 'new')).map(m => [m.id, m]));
    let slot = currentMain - [...replaced.values()].filter(m => m.active && m.tier === 'main' && m.level === level).length;
    const out = results.map(r => {
      let tier = null;
      const ok = r.status === 'ok';
      if (ok) { slot += 1; tier = slot <= MAIN_TARGET ? 'main' : 'reserve'; }
      return {
        index: r.index,
        ref: r.ref,
        ok,
        status: r.status,
        tier,
        matches: r.matches,
        errors: describe(r.errors),
        warnings: describe(r.warnings),
        question: r.question
      };
    });

    res.json({
      success: true,
      chapter: { id: chapter.id, subject: chapter.subject, topic: chapter.topic, subtopic: chapter.subtopic, level, focusTags: chapter.focus_tags || [] },
      mainBefore: currentMain,
      mainTarget: MAIN_TARGET,
      summary: {
        ok: out.filter(r => r.ok).length,
        blocked: out.filter(r => !r.ok).length,
        toMain: out.filter(r => r.tier === 'main').length,
        toReserve: out.filter(r => r.tier === 'reserve').length
      },
      results: out
    });
  } catch (error) {
    console.error("❌ Admin pool check error:", error);
    res.status(500).json({ success: false, error: "Could not check these questions." });
  }
});

// ----------------------------------------------------------------------
router.post('/api/admin/pool/import', ...guard, async (req, res) => {
  try {
    const body = readBatchBody(req.body);
    if (body.error) return res.status(400).json({ success: false, error: body.error });
    const { chapter, level, error: chapterError } = await resolveChapter(body.subtopicId, body.level);
    if (chapterError) return res.status(400).json({ success: false, error: chapterError });

    const results = await analyseBatch(chapter, body.questions);
    const clean = results.filter(r => r.status === 'ok');
    const skipped = results.filter(r => r.status !== 'ok')
      .map(r => ({ index: r.index, status: r.status, errors: describe(r.errors), matches: r.matches }));

    let saved = [];
    let replaced = { deleted: 0, disabled: 0 };
    if (clean.length) {
      const { data, error } = await supabase.rpc('admin_import_with_replace', {
        p_admin: req.verifiedUserId,
        p_subtopic: chapter.id,
        p_level: level,
        p_type: 'Objective',
        p_rows: clean.map(r => ({
          question: r.question.question,
          options: r.question.options,
          correct: r.question.correctOptionIndex,
          explanation: r.question.explanation,
          tags: r.question.tags
        })),
        p_main_target: MAIN_TARGET,
        p_replace: [...new Set(clean.flatMap(r => r.replaceIds))],
        p_origin: body.originNote
      });
      if (error) {
        const code = String(error.message || '').match(/IMPORT_[A-Z_]+/)?.[0];
        if (code === 'IMPORT_ALREADY_SAVED' || code === 'IMPORT_REPLACE_GONE') {
          return res.status(409).json({ success: false, error: 'This chapter changed since the check. Press Re-check, then save again. Nothing was saved.' });
        }
        if (code) return res.status(400).json({ success: false, error: `Import refused (${code}).` });
        throw error;
      }
      saved = data?.saved || [];
      replaced = { deleted: data?.deleted || 0, disabled: data?.disabled || 0 };
    }

    console.log(`🗂️ Admin import: ${saved.length} saved (${saved.filter(s => s.tier === 'main').length} main) to chapter ${chapter.id} L${level}, ${skipped.length} skipped, ${replaced.deleted + replaced.disabled} replaced`);
    res.json({
      success: true,
      saved: saved.length,
      toMain: saved.filter(s => s.tier === 'main').length,
      toReserve: saved.filter(s => s.tier === 'reserve').length,
      replaced,
      skipped,
      savedIndexes: clean.map(r => r.index)
    });
  } catch (error) {
    console.error("❌ Admin pool import error:", error);
    res.status(500).json({ success: false, error: "Import failed — nothing was saved." });
  }
});

// ----------------------------------------------------------------------
// Gemini-made questions waiting for an admin. Filter by chapter or subject.
router.get('/api/admin/pool/review', ...guard, async (req, res) => {
  try {
    const meta = await getPoolMeta();
    const page = Math.max(0, parseInt(req.query.page, 10) || 0);
    let query = supabase
      .from('question_pool')
      .select('id, subtopic_id, level, question_text, options, correct_option_index, explanation, tags, served_count, attempt_users, correct_count, created_at', { count: 'exact' })
      .eq('source', 'gemini')
      .eq('is_active', true)
      .is('reviewed_at', null)
      .not('subtopic_id', 'is', null)
      .order('created_at', { ascending: true })
      .range(page * REVIEW_PAGE_SIZE, page * REVIEW_PAGE_SIZE + REVIEW_PAGE_SIZE - 1);

    if (req.query.subtopicId) {
      query = query.eq('subtopic_id', Number(req.query.subtopicId));
    } else if (typeof req.query.subject === 'string' && req.query.subject) {
      const ids = (meta.taxBySubject.get(req.query.subject) || []).map(t => t.id);
      if (!ids.length) return res.json({ success: true, total: 0, page, pageSize: REVIEW_PAGE_SIZE, questions: [] });
      query = query.in('subtopic_id', ids);
    }

    const { data, error, count } = await query;
    if (error) throw error;
    const questions = (data || []).map(r => {
      const c = meta.taxById.get(r.subtopic_id);
      return {
        id: r.id,
        subtopicId: r.subtopic_id,
        level: r.level,
        subject: c?.subject, topic: c?.topic, subtopic: c?.subtopic,
        focusTags: c?.focus_tags || [],
        question: r.question_text,
        options: r.options,
        correctOptionIndex: r.correct_option_index,
        explanation: r.explanation,
        tags: r.tags,
        attemptedBy: r.attempt_users,
        correctBy: r.correct_count,
        createdAt: r.created_at
      };
    });
    res.json({ success: true, total: count || 0, page, pageSize: REVIEW_PAGE_SIZE, questions });
  } catch (error) {
    console.error("❌ Admin review list error:", error);
    res.status(500).json({ success: false, error: "Could not load the review list." });
  }
});

// ----------------------------------------------------------------------
// action: 'approve' | 'edit' (with question) | 'remove'
// remove: never attempted by anyone -> deleted; otherwise only switched off
// (is_active = false) so students' history, Library saves and grading stay.
router.post('/api/admin/pool/review', ...guard, async (req, res) => {
  try {
    const { id, action, question } = req.body || {};
    if (!UUID_RE.test(String(id || ''))) return res.status(400).json({ success: false, error: 'Valid question id required.' });

    const { data: row, error: rowErr } = await supabase
      .from('question_pool')
      .select('id, subtopic_id, type')
      .eq('id', id)
      .maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) return res.status(404).json({ success: false, error: 'Question not found.' });

    const reviewed = { reviewed_at: new Date().toISOString(), reviewed_by: req.verifiedUserId };

    if (action === 'approve') {
      const { error } = await supabase.from('question_pool').update(reviewed).eq('id', id);
      if (error) throw error;
      return res.json({ success: true, result: 'approved' });
    }

    if (action === 'edit') {
      if (row.type !== 'Objective') return res.status(400).json({ success: false, error: 'Only objective questions can be edited here.' });
      const meta = await getPoolMeta();
      const chapter = meta.taxById.get(row.subtopic_id) || { focus_tags: [] };
      const { q, errors } = inspectQuestion(question, chapter);
      if (errors.length) return res.status(400).json({ success: false, error: describe(errors).map(e => e.message).join('; ') });
      const { error } = await supabase.from('question_pool').update({
        question_text: q.question,
        options: q.options,
        correct_option_index: q.correctOptionIndex,
        explanation: q.explanation || null,
        tags: q.tags,
        ...reviewed
      }).eq('id', id);
      if (error) throw error;
      return res.json({ success: true, result: 'edited' });
    }

    if (action === 'remove') {
      const { count, error: ledgerErr } = await supabase
        .from('attempts_ledger')
        .select('id', { count: 'exact', head: true })
        .eq('question_id', id);
      if (ledgerErr) throw ledgerErr;

      if (!count) {
        const { error } = await supabase.from('question_pool').delete().eq('id', id);
        if (error) throw error;
        return res.json({ success: true, result: 'deleted' });
      }
      const { error } = await supabase.from('question_pool').update({ is_active: false, ...reviewed }).eq('id', id);
      if (error) throw error;
      return res.json({ success: true, result: 'disabled', attemptedBy: count });
    }

    res.status(400).json({ success: false, error: "action must be 'approve', 'edit' or 'remove'." });
  } catch (error) {
    console.error("❌ Admin review action error:", error);
    res.status(500).json({ success: false, error: "Could not update this question." });
  }
});

// ----------------------------------------------------------------------
// Chapter focus tags. Tags are trimmed, lower-cased, de-duplicated.
// Removing a tag also removes it from the chapter's questions.
// 30: besides its own tags, a chapter lists cross-chapter topic tags ("amendments")
// and, for umbrella chapters, the names of other chapters. Same limit in the frontend.
const MAX_FOCUS_TAGS = 30;
const MAX_TAG_CHARS = 100;

router.post('/api/admin/pool/focus-tags', ...guard, async (req, res) => {
  try {
    const { subtopicId, tags } = req.body || {};
    const meta = await getPoolMeta();
    const chapter = meta.taxById.get(Number(subtopicId));
    if (!chapter) return res.status(400).json({ success: false, error: 'Chapter not found.' });
    if (!Array.isArray(tags)) return res.status(400).json({ success: false, error: 'tags must be a list.' });

    const clean = cleanFocusTags(tags);
    if (clean.length > MAX_FOCUS_TAGS) return res.status(400).json({ success: false, error: `At most ${MAX_FOCUS_TAGS} tags per chapter.` });
    if (clean.some(t => t.length > MAX_TAG_CHARS)) return res.status(400).json({ success: false, error: `Keep each tag to ${MAX_TAG_CHARS} characters or fewer.` });

    const { data, error } = await supabase.rpc('admin_set_focus_tags', { p_subtopic: chapter.id, p_tags: clean });
    if (error) throw error;
    invalidatePoolMeta();
    const row = (data || [])[0] || {};
    console.log(`🏷️ Focus tags for chapter ${chapter.id}: [${clean.join(', ')}]`);
    res.json({
      success: true,
      focusTags: row.focus_tags || clean,
      untaggedQuestions: row.untagged_questions || 0,
      tagsRemovedFrom: row.tags_removed_from || 0
    });
  } catch (error) {
    console.error("❌ Admin focus tags error:", error);
    res.status(500).json({ success: false, error: "Could not save the tags." });
  }
});

export default router;
