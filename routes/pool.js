import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { cleanAiText } from '../services/examPatterns.js';
import { aiPickChapters, chapterOption, exactOptions, similarTagOptions } from '../services/pool/matchTopic.js';
import { SUBJECT_SYNONYM_LIST, gaSubjects, getPoolMeta, normAlias, subjectsForSynonym } from '../services/pool/meta.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE 4 (NEW): SUBMIT AN ATTEMPT
// Upserts into attempts_ledger keyed on (student_id, question_id) —
// same row gets updated on retry, never duplicated, thanks to the
// unique constraint on the table. Only place correct_option_index /
// explanation get sent back to the frontend is AFTER this call.
// ======================================================================
router.post('/api/pool/submit-attempt', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { questionId, selectedOptionIndex } = req.body;

    if (!questionId) {
      return res.status(400).json({ success: false, error: "questionId missing." });
    }

    const { data: questionRow, error: qErr } = await supabase
      .from('question_pool')
      .select('*')
      .eq('id', questionId)
      .single();

    if (qErr || !questionRow) {
      return res.status(404).json({ success: false, error: "Question not found in pool." });
    }

    // Written answers are checked via /api/tests/evaluate-subjective —
    // this route only handles Objective correctness right now.
    const isCorrect = questionRow.type === 'Objective'
      ? parseInt(selectedOptionIndex) === questionRow.correct_option_index
      : false;

    // record_attempts: insert-or-update the ledger row (never touches the
    // 'saved' column), bump times_attempted, and on the first attempt only
    // update the question's global attempt_users / correct_count.
    const { error: upsertErr } = await supabase.rpc('record_attempts', {
      p_student: studentId,
      p_rows: [{ question_id: questionId, is_correct: isCorrect }]
    });

    if (upsertErr) throw upsertErr;

    res.json({
      success: true,
      is_correct: isCorrect,
      correct_option_index: questionRow.correct_option_index,
      explanation: questionRow.explanation
    });

  } catch (error) {
    console.error("❌ Submit Attempt Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit attempt." });
  }
});

// ======================================================================
// 🎯 ROUTE 5 (NEW): TOGGLE SAVE
// Save is only allowed on a question that's already been attempted
// (product decision) — so this just updates the existing ledger row,
// it never creates one.
// ======================================================================
router.post('/api/pool/toggle-save', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { questionId, saved } = req.body;

    if (!questionId || typeof saved !== 'boolean') {
      return res.status(400).json({ success: false, error: "questionId and saved (boolean) are required." });
    }

    const { data, error } = await supabase
      .from('attempts_ledger')
      .update({ saved })
      .eq('student_id', studentId)
      .eq('question_id', questionId)
      .select()
      .single();

    if (error || !data) {
      return res.status(404).json({ success: false, error: "No attempt found for this question — it must be attempted before it can be saved." });
    }

    res.json({ success: true, saved: data.saved });

  } catch (error) {
    console.error("❌ Toggle Save Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to toggle save state." });
  }
});

// ======================================================================
// 🎯 ROUTE 7 (NEW): GET SAVED QUESTIONS
// Powers Library.jsx (full saved-question details) and Statistics.jsx
// (saved-question count). Joins attempts_ledger -> question_pool so the
// full question text/options/explanation come back in one call — safe to
// show full answer data here since these are ALWAYS post-attempt saves.
// ======================================================================
router.get('/api/pool/saved-questions', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified

    const { data, error } = await supabase
      .from('attempts_ledger')
      .select('question_id, is_correct, attempted_at, question_pool(question_text, question_image, options, correct_option_index, explanation, target_exam, subject, topic, type)')
      .eq('student_id', studentId)
      .eq('saved', true)
      .order('attempted_at', { ascending: false });

    if (error) throw error;

    const savedQuestions = (data || [])
      .filter(row => row.question_pool) // guard against a question that was deleted from the pool after being saved
      .map(row => ({
        id: row.question_id,
        question: row.question_pool.question_text,
        image: row.question_pool.question_image,
        options: row.question_pool.options,
        correctOptionIndex: row.question_pool.correct_option_index,
        explanation: row.question_pool.explanation,
        exam: row.question_pool.target_exam,
        subject: row.question_pool.subject,
        topic: row.question_pool.topic,
        type: row.question_pool.type,
        wasCorrect: row.is_correct,
        savedAt: row.attempted_at
      }));

    res.json({ success: true, savedQuestions, count: savedQuestions.length });

  } catch (error) {
    console.error("❌ Saved Questions Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch saved questions." });
  }
});

// ----------------------------------------------------------------------
// 🎯 ROUTE: MATCH A TYPED TOPIC TO CHAPTERS
// POST /api/pool/match-topic  { text, subjects?: string[], level?: 1|2 }
// Response: { success, match, options }
//   match 'exact'   -> sure hit(s). 1 option: use it directly. 2+: show chips.
//   match 'suggest' -> "Kya aapka matlab ye tha?" chips (fuzzy or AI pick).
//   match 'none'    -> no chapter fits; frontend may offer off-syllabus.
//   option: { label, detail, subject, kind, subtopicIds: [], focusTag?, crossTopic? }
//   (see services/pool/matchTopic.js)
// The typed text never creates a chapter and never reaches the
// generation prompt for matched chapters.
// ----------------------------------------------------------------------
const rateLimitMatchTopic = createPerMinuteRateLimit('match-topic', 40);
router.post('/api/pool/match-topic', requireAuth, rateLimitMatchTopic, async (req, res) => {
  try {
    const text = cleanAiText(req.body?.text, 80);
    if (normAlias(text).length < 2) return res.status(400).json({ success: false, error: "Type a topic name." });

    const meta = await getPoolMeta();
    const level = [1, 2].includes(Number(req.body?.level)) ? Number(req.body.level) : null;
    let subjects = (Array.isArray(req.body?.subjects) ? req.body.subjects : [])
      .map(String).filter(s => meta.subjects.has(s));
    if (!subjects.length) subjects = null;

    // 0) Whole subject ("polity", "science", "gk" ...).
    const synonymSubjects = subjectsForSynonym(text, meta);
    if (synonymSubjects && synonymSubjects.length) {
      const inScope = subjects ? synonymSubjects.filter(s => subjects.includes(s)) : synonymSubjects;
      if (inScope.length) {
        const ids = meta.taxonomy
          .filter(c => inScope.includes(c.subject) && (!level || (c.levels || []).includes(level)))
          .map(c => c.id);
        if (ids.length) {
          return res.json({
            success: true,
            match: 'exact',
            options: [{ label: inScope.join(' + '), detail: 'Whole subject', subject: inScope.length === 1 ? inScope[0] : null, kind: 'subject', subtopicIds: ids }]
          });
        }
      }
    }

    // 1) Exact / fuzzy in the database.
    const { data: rows, error } = await supabase.rpc('match_topic', {
      p_text: text,
      p_subjects: subjects,
      p_level: level
    });
    if (error) throw error;

    const exact = exactOptions({ text, rows: (rows || []).filter(r => r.match_kind !== 'fuzzy'), subjects, level, meta });
    if (exact.length) {
      return res.json({ success: true, match: 'exact', options: exact.slice(0, 8) });
    }

    const fuzzyRows = (rows || []).filter(r => r.match_kind === 'fuzzy');
    const similarTags = similarTagOptions({ text, subjects, level, meta });
    const best = Math.max(0, ...fuzzyRows.map(r => r.score), ...similarTags.map(t => t.score));
    const strongFuzzy = fuzzyRows.filter(r => r.score >= Math.max(0.3, best * 0.75));
    const strongTags = similarTags.filter(t => t.score >= best * 0.75);

    const fuzzyOptions = () => {
      const found = strongFuzzy.filter(r => meta.taxById.has(r.subtopic_id));
      const chapters = found.map(r => meta.taxById.get(r.subtopic_id));
      const options = [
        ...found.map(r => ({ score: r.score, option: chapterOption(meta.taxById.get(r.subtopic_id)) })),
        ...strongTags
      ].sort((a, b) => b.score - a.score).slice(0, 6).map(x => x.option);
      // Several hits inside one topic -> also offer the whole topic.
      const byTopic = new Map();
      for (const c of chapters) {
        const k = `${c.subject}|${c.topic}`;
        if (!byTopic.has(k)) byTopic.set(k, []);
        byTopic.get(k).push(c);
      }
      for (const list of byTopic.values()) {
        if (list.length < 2) continue;
        const all = (meta.taxBySubject.get(list[0].subject) || [])
          .filter(c => c.topic === list[0].topic && (!level || (c.levels || []).includes(level)));
        options.unshift({ label: list[0].topic, detail: `${list[0].subject} · all ${all.length} chapters`, subject: list[0].subject, kind: 'topic', subtopicIds: all.map(c => c.id) });
      }
      return options;
    };

    if (best >= 0.45) {
      return res.json({ success: true, match: 'suggest', options: fuzzyOptions() });
    }

    // 2) Gemini picks from our own chapter list (closed set).
    const aiIds = await aiPickChapters({ text, subjects, level, meta, userId: req.verifiedUserId });
    if (aiIds && aiIds.length) {
      return res.json({ success: true, match: 'suggest', options: aiIds.map(id => chapterOption(meta.taxById.get(id))) });
    }

    // 3) Weak fuzzy hits are better than nothing.
    if (strongFuzzy.length) {
      return res.json({ success: true, match: 'suggest', options: fuzzyOptions() });
    }

    return res.json({ success: true, match: 'none', options: [] });
  } catch (error) {
    console.error("❌ Match Topic Error:", error);
    res.status(500).json({ success: false, error: "Could not check this topic right now. Please try again." });
  }
});

// ----------------------------------------------------------------------
// 🎯 ROUTE: SUBJECT + CHAPTER LIST (for pickers in the frontend)
// GET /api/pool/taxonomy -> { subjects: [{ subject, group, poolEnabled,
//   language, aliases: [search words], chapters: [{ id, topic, subtopic, levels }] }] }
// ----------------------------------------------------------------------
// Search words per subject for the frontend subject picker, built from
// SUBJECT_SYNONYM_LIST so the picker and the topic matcher share one list.
// A word that covers several subjects ("science", "gk") is given to each of them.
function subjectSearchAliases(meta) {
  const bySubject = new Map();
  for (const [words, targets] of SUBJECT_SYNONYM_LIST) {
    const list = targets[0] === '@GA' ? gaSubjects(meta) : targets;
    for (const subject of list) {
      if (!bySubject.has(subject)) bySubject.set(subject, []);
      bySubject.get(subject).push(...words);
    }
  }
  return bySubject;
}

router.get('/api/pool/taxonomy', requireAuth, async (req, res) => {
  try {
    const meta = await getPoolMeta();
    const aliasMap = subjectSearchAliases(meta);
    const subjects = [...meta.subjects.values()]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(s => ({
        subject: s.subject,
        group: s.subject_group,
        poolEnabled: s.pool_enabled,
        language: s.question_language,
        aliases: [...new Set(aliasMap.get(s.subject) || [])],
        chapters: (meta.taxBySubject.get(s.subject) || [])
          .slice()
          .sort((a, b) => a.topic.localeCompare(b.topic) || a.sort_order - b.sort_order)
          .map(c => ({ id: c.id, topic: c.topic, subtopic: c.subtopic, levels: c.levels, focusTags: c.focus_tags || [] }))
      }));
    res.json({ success: true, subjects });
  } catch (error) {
    console.error("❌ Taxonomy Load Error:", error);
    res.status(500).json({ success: false, error: "Could not load subjects." });
  }
});

export default router;
