import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { getPoolMeta, invalidatePoolMeta } from '../services/pool/meta.js';
import { questionVersion, savePaperEdits, storedQuestion } from '../services/paperEdits.js';
import { publishPaper, readPaper } from '../services/paperImport.js';
import { paperQuestions } from '../services/papers.js';
import { resolveFigures, uploadFigures } from '../services/questionImages.js';
import { UUID_RE, applyLatexSafetyNet, figureKey, isFigure, isSimilarEnough, questionWordSet, wordSetSimilarity } from '../services/textUtils.js';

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
//   GET  /api/admin/question-reports         questions students reported,
//                                 most reported first (+ /count for the tab)
//   POST /api/admin/question-reports/resolve edit / remove / ignore / done
//   POST /api/admin/question-reports/save-paper corrected questions of one
//                                 Test Series paper, saved together
//   POST /api/admin/papers/check    a whole Test Series paper from one file:
//                                 problems, new folders, preview. Saves nothing.
//   POST /api/admin/papers/publish  same checks again, then the pictures, the
//                                 folders and the paper are saved
//   POST /api/admin/pool/focus-tags  set a chapter's focus-tag list (set it
//                                 BEFORE importing that chapter: tags are
//                                 only added to questions at import)
//
// Question shape sent by the frontend:
//   { question, image?, options: [4 strings], correctOptionIndex (0-3),
//     explanation?, tags?: [strings from the chapter's focus_tags],
//     ref?: the page's own id for this question,
//     decisions?: { "<match key>": "both" | "new" } }
//
// image, and any option, can be a picture (services/questionImages.js).
//
// Duplicates (22 Dec 2026) — compared only inside the question's own chapter:
//   status 'skip'    exactly the same question (text, options, answer) is
//                    already there -> never saved, the page can show it
//   status 'decide'  same pictures (or none) and 85%+ of the words match -> not saved until the admin has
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
  image_broken: 'A picture is broken or not a kind we can use (SVG, PNG, JPG, WebP)',
  image_too_big: 'A picture is too big (SVG 200 KB, others 1 MB)',
  image_unsafe: 'A drawing contains something that is not allowed (script, link, outside file)',
  no_explanation: 'No explanation',
  same_options: 'Two options are the same',
  unknown_tags: 'Some tags are not in this chapter\'s list and will be dropped'
};

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
}

// Normalises one incoming question and lists what is wrong with it.
// errors   -> question is NOT saved
// warnings -> saved, but the admin should look
// extraTags: tags the page will save for this chapter just before importing.
// Returns q (as it would be stored: pictures are paths), shown (as it came,
// for the page: the pictures are not in the bucket yet) and files to upload.
function inspectQuestion(raw, chapter, extraTags = [], stored = {}) {
  const rawIndex = raw?.correctOptionIndex ?? raw?.correct ?? null;
  const parsedIndex = rawIndex === null || rawIndex === '' ? NaN : Number(rawIndex);
  let q = {
    question: cleanText(raw?.question),
    image: cleanText(raw?.image),
    options: Array.isArray(raw?.options) ? raw.options.map(cleanText) : [],
    correctOptionIndex: Number.isInteger(parsedIndex) ? parsedIndex : null,
    explanation: cleanText(raw?.explanation),
    tags: Array.isArray(raw?.tags)
      ? [...new Set(raw.tags.map(t => cleanText(String(t)).toLowerCase()).filter(Boolean))]
      : []
  };
  q = applyLatexSafetyNet(q);
  const shown = q;
  const figures = resolveFigures(q, chapter.id, stored);
  q = { ...q, image: figures.image, options: figures.options };

  const errors = [...figures.errors];
  const warnings = [];
  if (q.question.length < 5) errors.push('question_missing');
  if (q.options.length !== 4 || q.options.some(o => !o)) errors.push('options_not_4');
  if (q.correctOptionIndex === null || q.correctOptionIndex < 0 || q.correctOptionIndex > 3) errors.push('answer_missing');
  if (q.question.length > MAX_QUESTION_CHARS
      || q.options.some(o => !isFigure(o) && o.length > MAX_OPTION_CHARS)
      || q.explanation.length > MAX_EXPLANATION_CHARS) errors.push('too_long');

  if (!q.explanation) warnings.push('no_explanation');
  if (new Set(q.options.map(o => o.toLowerCase())).size < q.options.length) warnings.push('same_options');
  const allowed = new Set([...(chapter.focus_tags || []), ...extraTags].map(t => t.toLowerCase()));
  const goodTags = q.tags.filter(t => allowed.has(t));
  if (goodTags.length < q.tags.length) warnings.push('unknown_tags');
  q.tags = goodTags;

  return { q, shown: { ...shown, tags: goodTags }, files: figures.files, errors, warnings };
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
    .select('id, level, tier, is_active, attempt_users, question_text, question_image, options, correct_option_index, explanation, tags')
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

// Identical text, same pictures, same set of options and same correct option (spacing and
// option order do not matter). A different answer is NOT identical: the admin
// has to see that pair.
const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
function exactKey({ question, image, options, correctOptionIndex }) {
  const opts = (Array.isArray(options) ? options : []).map(squash);
  return JSON.stringify([squash(question), image || null, [...opts].sort(), opts[correctOptionIndex] ?? null]);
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
      question: row.question_text, image: row.question_image, options: row.options || [], correctOptionIndex: row.correct_option_index,
      explanation: row.explanation || '', tags: row.tags || []
    }
  }));
  const candidates = existing.map(entry => ({
    entry,
    words: questionWordSet(entry.question.question, entry.question.options),
    figures: figureKey(entry.question.image, entry.question.options),
    exact: exactKey(entry.question)
  }));

  return questions.map((raw, index) => {
    const { q, shown, files, errors, warnings } = inspectQuestion(raw, chapter, extraTags);
    const ref = String(raw?.ref ?? `i${index}`).slice(0, 80);
    const base = { index, ref, warnings, question: q, shown, files, matches: [], replaceIds: [] };
    if (errors.length) return { ...base, status: 'error', errors };

    const words = questionWordSet(q.question, q.options);
    const figures = figureKey(q.image, q.options);
    const exact = exactKey(q);
    const same = candidates.find(c => c.exact === exact);
    if (same) return { ...base, status: 'skip', errors: ['duplicate_exact'], matches: [{ ...same.entry, percent: 100 }] };

    const similar = candidates
      .filter(c => c.figures === figures)
      .map(c => ({ entry: c.entry, ratio: wordSetSimilarity(words, c.words) }))
      .filter(c => isSimilarEnough(c.ratio))
      .sort((x, y) => y.ratio - x.ratio);

    // Later questions of this batch are compared with this one too.
    candidates.push({ entry: { key: `file:${ref}`, source: 'file', ref, index, question: shown }, words, figures, exact });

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
        question: r.shown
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
      const pictures = await uploadFigures(clean.flatMap(r => r.files));
      if (pictures) console.log(`🖼️ Question images: ${pictures} uploaded for chapter ${chapter.id}`);
      const { data, error } = await supabase.rpc('admin_import_with_replace', {
        p_admin: req.verifiedUserId,
        p_subtopic: chapter.id,
        p_level: level,
        p_type: 'Objective',
        p_rows: clean.map(r => ({
          question: r.question.question,
          image: r.question.image,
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
      .select('id, subtopic_id, level, question_text, question_image, options, correct_option_index, explanation, tags, served_count, attempt_users, correct_count, created_at', { count: 'exact' })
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
        image: r.question_image,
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
// Saves the admin's corrected version of a pool question (row: id,
// subtopic_id, type). Returns what is wrong with it, or null when saved.
async function saveEditedQuestion(row, question, adminId) {
  if (row.type !== 'Objective') return 'Only objective questions can be edited here.';
  const meta = await getPoolMeta();
  const chapter = meta.taxById.get(row.subtopic_id) || { id: 0, focus_tags: [] };
  const { q, files, errors } = inspectQuestion(question, chapter, [], { image: row.question_image, options: row.options });
  if (errors.length) return describe(errors).map(e => e.message).join('; ');
  await uploadFigures(files);
  const { error } = await supabase.from('question_pool').update({
    question_text: q.question,
    question_image: q.image,
    options: q.options,
    correct_option_index: q.correctOptionIndex,
    explanation: q.explanation || null,
    tags: q.tags,
    reviewed_at: new Date().toISOString(),
    reviewed_by: adminId
  }).eq('id', row.id);
  if (error) throw error;
  return null;
}

// Marks a question's open reports as handled. upTo = newest report the admin
// has seen: one that came in after that stays on the list.
async function closeReports(questionKey, status, adminId, upTo = null) {
  let query = supabase
    .from('question_reports')
    .update({ status, resolved_at: new Date().toISOString(), resolved_by: adminId })
    .eq('question_key', questionKey)
    .eq('status', 'open');
  if (upTo !== null) query = query.lte('id', upTo);
  const { error } = await query;
  if (error) throw error;
}

// The question is not served to anyone any more, but stays in the database:
// students' history, Library saves and the grading of open papers need it.
async function switchOffQuestion(id, adminId) {
  const { error } = await supabase.from('question_pool')
    .update({ is_active: false, reviewed_at: new Date().toISOString(), reviewed_by: adminId })
    .eq('id', id);
  if (error) throw error;
  await closeReports(id, 'removed', adminId);
}

// action: 'approve' | 'edit' (with question) | 'remove'
// remove: never attempted by anyone -> deleted; otherwise only switched off
// (is_active = false) so students' history, Library saves and grading stay.
router.post('/api/admin/pool/review', ...guard, async (req, res) => {
  try {
    const { id, action, question } = req.body || {};
    if (!UUID_RE.test(String(id || ''))) return res.status(400).json({ success: false, error: 'Valid question id required.' });

    const { data: row, error: rowErr } = await supabase
      .from('question_pool')
      .select('id, subtopic_id, type, question_image, options')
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
      const problem = await saveEditedQuestion(row, question, req.verifiedUserId);
      if (problem) return res.status(400).json({ success: false, error: problem });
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
      await switchOffQuestion(id, req.verifiedUserId);
      return res.json({ success: true, result: 'disabled', attemptedBy: count });
    }

    res.status(400).json({ success: false, error: "action must be 'approve', 'edit' or 'remove'." });
  } catch (error) {
    console.error("❌ Admin review action error:", error);
    res.status(500).json({ success: false, error: "Could not update this question." });
  }
});

// ----------------------------------------------------------------------
// 🚩 Questions students reported (question_reports, written by
// routes/reports.js). One entry per question with all its open reports.
// Nothing is switched off automatically: the admin decides here.
const REPORTED_PAGE_SIZE = { pool: 20, test: 5 }; // questions / papers
const MAX_REPORTED_SHOWN = { pool: 200, test: 50 };

// { pool, test, papers }: reported pool questions, Test Series questions, and
// the papers these are in.
async function reportedCounts() {
  const { data, error } = await supabase.rpc('admin_reported_counts');
  if (error) throw error;
  return data?.[0] || { pool: 0, test: 0, papers: 0 };
}

router.get('/api/admin/question-reports/count', ...guard, async (req, res) => {
  try {
    res.json({ success: true, counts: await reportedCounts() });
  } catch (error) {
    console.error("❌ Admin reported count error:", error);
    res.status(500).json({ success: false, error: "Could not load the number of reported questions." });
  }
});

const reportInfo = (r) => ({
  key: r.question_key,
  reports: r.reports,
  reasons: r.reasons || {},
  notes: r.notes || [],
  lastReportId: r.last_report_id,
  lastReportedAt: r.last_reported_at,
  closedBefore: r.closed_before
});

async function reportedPoolQuestions(rows) {
  if (!rows.length) return [];
  const [meta, { data, error }] = await Promise.all([
    getPoolMeta(),
    supabase.from('question_pool')
      .select('id, subtopic_id, level, subject, topic, type, question_text, question_image, options, correct_option_index, explanation, tags, is_active, attempt_users, correct_count')
      .in('id', rows.map(r => r.question_id))
  ]);
  if (error) throw error;
  const byId = new Map(data.map(q => [q.id, q]));
  return rows.map(r => {
    const q = byId.get(r.question_id);
    if (!q) return null; // deleted a moment ago
    const c = meta.taxById.get(q.subtopic_id);
    return {
      ...reportInfo(r),
      kind: 'pool',
      type: q.type,
      subject: c?.subject || q.subject, chapter: c?.subtopic || q.topic || 'Off-syllabus', level: q.level,
      focusTags: c?.focus_tags || [],
      active: q.is_active,
      attemptedBy: q.attempt_users,
      correctBy: q.correct_count,
      question: q.question_text, image: q.question_image, options: q.options || [], correctOptionIndex: q.correct_option_index,
      explanation: q.explanation, tags: q.tags || []
    };
  }).filter(Boolean);
}

// One entry per paper with all its reported questions; the rows come sorted.
async function reportedPapers(rows) {
  if (!rows.length) return [];
  const ids = [...new Set(rows.map(r => r.test_id))];
  const { data, error } = await supabase.from('mock_tests').select('id, title, category_name, series_name, questions_list, sections').in('id', ids);
  if (error) throw error;
  const byId = new Map(data.map(t => [t.id, t]));
  return ids.filter(id => byId.has(id)).map(id => {
    const test = byId.get(id);
    const all = paperQuestions(test);
    const own = rows.filter(r => r.test_id === id);
    return {
      testId: id, title: test.title, category: test.category_name, series: test.series_name,
      reports: own.reduce((n, r) => n + r.reports, 0),
      questions: own.map(r => {
        // A paper that got shorter meanwhile: keep the entry, so it can be closed.
        const q = all[r.test_question_no - 1];
        const stored = storedQuestion(test, r.test_question_no);
        const correct = Number.parseInt(q?.correct ?? q?.correctOptionIndex, 10);
        return {
          ...reportInfo(r),
          kind: 'test',
          type: q?.type || 'Objective',
          questionNo: r.test_question_no, sectionName: q?.sectionName || null,
          version: stored ? questionVersion(stored) : null, // null: cannot be edited
          question: q?.question || 'This question is not in the paper any more.', image: q?.image || null, options: q?.options || [],
          correctOptionIndex: Number.isInteger(correct) ? correct : null,
          explanation: q?.explanation || null, tags: []
        };
      })
    };
  });
}

// ?kind=pool: questions, ?kind=test: papers. ?limit= how many of them (the
// page asks for more each time).
router.get('/api/admin/question-reports', ...guard, async (req, res) => {
  try {
    const kind = req.query.kind === 'test' ? 'test' : 'pool';
    const limit = Math.min(MAX_REPORTED_SHOWN[kind], Math.max(1, parseInt(req.query.limit, 10) || REPORTED_PAGE_SIZE[kind]));
    const [counts, { data, error }] = await Promise.all([
      reportedCounts(),
      supabase.rpc('admin_reported_list', { p_kind: kind, p_limit: limit })
    ]);
    if (error) throw error;
    res.json({
      success: true, counts,
      ...(kind === 'test' ? { papers: await reportedPapers(data || []) } : { questions: await reportedPoolQuestions(data || []) })
    });
  } catch (error) {
    console.error("❌ Admin reported list error:", error);
    res.status(500).json({ success: false, error: "Could not load the reported questions." });
  }
});

// Checks a corrected question of a paper with the rules of the pool.
const PAPER_FIGURES = { id: 'tests', focus_tags: [] }; // its pictures go into the folder "tests"
function inspectPaperQuestion(question, old) {
  const { q, files, errors } = inspectQuestion(question, PAPER_FIGURES, [], old);
  // The same clean-up for the stored options, so only real changes count.
  const tidy = (options) => applyLatexSafetyNet({ options: options.map(o => cleanText(String(o))) }).options;
  return { q, files, messages: describe(errors).map(e => e.message), tidy };
}

// body: { testId, confirmed?, edits: [{ questionNo, version, lastReportId, question }] }
// All edits or none. saved: false comes with
//   problems  what is wrong, per question
//   confirm   { attempts } whose marks would change: send again with confirmed
router.post('/api/admin/question-reports/save-paper', ...guard, async (req, res) => {
  try {
    const { testId, edits, confirmed } = req.body || {};
    const valid = typeof testId === 'string' && testId && Array.isArray(edits) && edits.length > 0 && edits.length <= MAX_IMPORT_BATCH
      && edits.every(e => Number.isInteger(e?.questionNo) && e.questionNo > 0 && typeof e.version === 'string' && e.question
        && (e.lastReportId == null || Number.isSafeInteger(e.lastReportId)))
      && new Set(edits.map(e => e.questionNo)).size === edits.length;
    if (!valid) return res.status(400).json({ success: false, error: 'Nothing to save. Reload the list and try again.' });

    const result = await savePaperEdits({
      testId, edits, confirmed: confirmed === true, adminId: req.verifiedUserId, inspect: inspectPaperQuestion, upload: uploadFigures
    });
    if (result.error) return res.status(result.status).json({ success: false, error: result.error });
    if (result.saved) console.log(`✏️ Paper corrected: ${testId}, questions ${edits.map(e => e.questionNo).join(', ')}, ${result.attempts} attempt(s) marked again`);
    res.json({ success: true, ...result, ...(result.saved ? { counts: await reportedCounts() } : {}) });
  } catch (error) {
    console.error("❌ Paper correction error:", error);
    res.status(500).json({ success: false, error: "The changes could not be saved. Nothing was changed, please try again." });
  }
});

// ---- A whole paper from one file (services/paperImport.js) ----
const inspectNewPaperQuestion = (question) => {
  const { q, shown, files, errors, warnings } = inspectQuestion(question, PAPER_FIGURES);
  const codes = [...errors, ...warnings.filter(w => w === 'same_options')];
  return { q, shown, files, messages: describe(codes).map(e => e.message) };
};

router.post('/api/admin/papers/check', ...guard, async (req, res) => {
  try {
    const { problems, warnings, place, summary, questions } = await readPaper(req.body?.paper, inspectNewPaperQuestion);
    res.json({ success: true, problems, warnings, place, summary, questions });
  } catch (error) {
    console.error("❌ Paper check error:", error);
    res.status(500).json({ success: false, error: "The file could not be checked. Please try again." });
  }
});

router.post('/api/admin/papers/publish', ...guard, async (req, res) => {
  try {
    const paper = await readPaper(req.body?.paper, inspectNewPaperQuestion);
    if (paper.problems.length) return res.status(400).json({ success: false, error: 'This paper has problems now. Choose the file again to see them.' });
    await uploadFigures(paper.files); // first, so a live paper always has its pictures
    const id = await publishPaper(paper.row);
    if (!id) return res.status(409).json({ success: false, error: `"${paper.summary.title}" is already in this folder.` });
    console.log(`📤 Paper published: ${id} "${paper.summary.title}" (${paper.summary.count} questions) by ${req.verifiedUserId}`);
    res.json({ success: true, id });
  } catch (error) {
    console.error("❌ Paper publish error:", error);
    res.status(500).json({ success: false, error: "The paper could not be published. Nothing is live, please try again." });
  }
});

// body: { key, action, lastReportId, question? }
//   pool question:        'edit' (with question) | 'remove' | 'ignore'
//   Test Series question: 'done' | 'ignore' (corrections: save-paper above)
router.post('/api/admin/question-reports/resolve', ...guard, async (req, res) => {
  try {
    const { key, action, lastReportId, question } = req.body || {};
    const upTo = Number(lastReportId);
    if (typeof key !== 'string' || !key || !Number.isSafeInteger(upTo) || upTo < 1) {
      return res.status(400).json({ success: false, error: 'key and lastReportId are required.' });
    }

    const { data: open, error: openErr } = await supabase
      .from('question_reports')
      .select('question_id, test_id')
      .eq('question_key', key)
      .eq('status', 'open')
      .limit(1)
      .maybeSingle();
    if (openErr) throw openErr;
    if (!open) return res.status(404).json({ success: false, error: 'These reports have already been handled. Reload the list.' });

    if (action === 'edit' && open.question_id) {
      const { data: row, error: rowErr } = await supabase.from('question_pool').select('id, subtopic_id, type, question_image, options').eq('id', open.question_id).maybeSingle();
      if (rowErr) throw rowErr;
      if (!row) return res.status(404).json({ success: false, error: 'Question not found.' });
      const problem = await saveEditedQuestion(row, question, req.verifiedUserId);
      if (problem) return res.status(400).json({ success: false, error: problem });
      await closeReports(key, 'fixed', req.verifiedUserId, upTo);
    } else if (action === 'remove' && open.question_id) {
      await switchOffQuestion(open.question_id, req.verifiedUserId);
    } else if (action === 'done' && open.test_id) {
      await closeReports(key, 'fixed', req.verifiedUserId, upTo);
    } else if (action === 'ignore') {
      await closeReports(key, 'ignored', req.verifiedUserId, upTo);
    } else {
      return res.status(400).json({ success: false, error: 'This action is not possible for this question.' });
    }

    console.log(`🚩 Reports handled: ${key} -> ${action}`);
    res.json({ success: true, result: action, counts: await reportedCounts() });
  } catch (error) {
    console.error("❌ Admin report action error:", error);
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
