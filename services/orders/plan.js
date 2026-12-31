import { supabase } from '../../lib/supabase.js';
import { cleanAiText } from '../examPatterns.js';
import { BRAINFEED_QUESTIONS_PER_SESSION, NEUX_PER_BRAINFEED_SESSION, NEUX_PER_OBJECTIVE_QUESTION, NEUX_PER_SUBJECTIVE_QUESTION } from '../neux.js';
import { getPoolMeta } from '../pool/meta.js';
import { cleanSource, resolveSource } from '../pool/scope.js';
import { UUID_RE } from '../textUtils.js';

// ======================================================================
// 🧾 ORDERS — checking what the page asks for
// A checked order: { feature, reference, clientKey, title, request, total, amount, obj, sub }
//   request.steps     [{ name, time, count, type, marks, neg, source }]  one per section
//   request.skipped   names of sections that cannot be practised yet (not charged)
//   AI Labs:   request.kind, request.sectionalTiming
//   BrainFeed: request.session, request.more, request.before (ids already in the
//              session), request.client (labels + topic, handed back to the page)
// Anything wrong with it is said now, before the student is charged.
// ======================================================================

const MODES = {
  standard: () => 'Standard Mock (exam pattern)',
  sections: () => 'Mixed / Sectional',
  flat: (type) => `${type} - Custom paper`,
  topic: (type) => `${type} - Topic practice`
};
const MAX_SECTIONS = 20;
const MAX_QUESTIONS = { standard: 200, sections: 200, flat: 100, topic: 100 }; // per section
const MAX_TOTAL = 1000;

export const modeOf = (request) => MODES[request.kind](request.steps[0].type);

const whole = (value, max) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
};
const mark = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1000 ? n : null;
};
const refuse = (error, status = 400) => ({ status, error });

export async function planAiLabsOrder(body) {
  const kind = Object.hasOwn(MODES, body.kind) ? body.kind : null;
  const clientKey = String(body.clientKey || '');
  if (!kind || !UUID_RE.test(clientKey)) return refuse("This test could not be recognised. Please reload the page.");
  const title = cleanAiText(body.title, 200);
  if (!title) return refuse("Please enter a test title to continue.");
  const sections = Array.isArray(body.sections) ? body.sections : [];
  const hasSections = kind === 'standard' || kind === 'sections';
  if (!sections.length || sections.length > (hasSections ? MAX_SECTIONS : 1)) return refuse("Please add at least one section to build the test.");

  const meta = await getPoolMeta();
  const steps = [];
  const skipped = [];
  for (const raw of sections) {
    const name = cleanAiText(raw?.name, 120) || title;
    const type = raw?.type === 'Subjective' && kind !== 'standard' ? 'Subjective' : 'Objective';
    const step = {
      name, type,
      time: whole(raw?.time, 1440),
      count: whole(raw?.count, MAX_QUESTIONS[kind]),
      marks: mark(raw?.marks),
      neg: mark(raw?.neg),
      source: cleanSource(raw, meta)
    };
    if (!step.count) return refuse(`Question count must be between 1 and ${MAX_QUESTIONS[kind]}.`);
    if (!step.time) return refuse("Duration must be a positive number greater than 0.");
    if (step.marks === null || step.neg === null) return refuse("Please check the marks and the negative marking.");
    if ((step.source.source === 'mock') !== (kind === 'standard')) return refuse("This test could not be recognised. Please reload the page.");
    const resolved = await resolveSource(step.source, meta);
    if (resolved.notAvailable) { skipped.push(name); continue; }
    if (resolved.error) return refuse(hasSections ? `${name}: ${resolved.error}` : resolved.error);
    steps.push(step);
  }
  if (!steps.length) return refuse("None of this exam's sections can be practised yet, so no test was created. You were not charged.", 422);

  const count = (type) => steps.filter(s => s.type === type).reduce((sum, s) => sum + s.count, 0);
  const obj = count('Objective');
  const sub = count('Subjective');
  if (obj + sub > MAX_TOTAL) return refuse(`A test can have at most ${MAX_TOTAL} questions.`);

  return {
    feature: 'ai_labs',
    // The id of the test. "AI-" and what follows it are known to several pages.
    reference: `AI-${kind === 'topic' ? 'TOPIC' : 'FULL'}-${Date.now()}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`,
    clientKey, title,
    request: { kind, sectionalTiming: hasSections && body.sectionalTiming === true, steps, skipped },
    total: obj + sub, obj, sub,
    amount: obj * NEUX_PER_OBJECTIVE_QUESTION + sub * NEUX_PER_SUBJECTIVE_QUESTION
  };
}

const MAX_CLIENT_CHARS = 20000;

// label: made by the caller (routes/orders.js), the same as for a saved session.
export async function planBrainfeedOrder(studentId, body, label) {
  const session = String(body.sessionId || '').toLowerCase();
  if (!UUID_RE.test(session)) return refuse("This session could not be recognised. Please reload the page.");
  const more = body.more === true;
  const before = (more && Array.isArray(body.before) ? body.before : []).map(String);
  if (before.length > MAX_TOTAL || !before.every(id => UUID_RE.test(id)) || (more && !before.length)) {
    return refuse("This session could not be recognised. Please reload the page.");
  }
  const client = body.client && typeof body.client === 'object' ? body.client : {};
  if (JSON.stringify(client).length > MAX_CLIENT_CHARS) return refuse("Invalid BrainFeed request.");

  if (more) {
    const { data, error } = await supabase.from('neux_reservations').select('id')
      .eq('user_id', studentId).eq('feature', 'brainfeed').eq('reference', session).eq('status', 'active').maybeSingle();
    if (error) throw error;
    if (!data) return refuse("This session could not be recognised. Please start a new one.", 409);
  }

  const meta = await getPoolMeta();
  const source = cleanSource({ ...body.target, source: 'practice' }, meta);
  const resolved = await resolveSource(source, meta);
  if (resolved.error) return refuse(resolved.error);

  const count = BRAINFEED_QUESTIONS_PER_SESSION;
  const clientKey = more ? `${session}:more:${before.length}` : session;
  return {
    feature: 'brainfeed',
    // A batch that failed was refunded and closed, so another try needs its own reference.
    reference: more ? `${clientKey}:${Date.now()}` : session,
    clientKey,
    title: label,
    request: {
      session, more, before,
      client: { exam: client.exam, subjectSection: client.subjectSection, subject: client.subject, examPick: client.examPick, topicOption: client.topicOption },
      steps: [{ name: label, count, type: 'Objective', source }],
      skipped: []
    },
    total: count, obj: count, sub: 0, amount: NEUX_PER_BRAINFEED_SESSION
  };
}
