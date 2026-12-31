import { randomUUID } from 'node:crypto';
import { isGeminiBusyError } from '../../lib/gemini.js';
import { supabase } from '../../lib/supabase.js';
import { BRAINFEED_NEUX_PER_QUESTION, NEUX_PER_OBJECTIVE_QUESTION, NEUX_PER_SUBJECTIVE_QUESTION } from '../neux.js';
import { getPoolMeta, shuffleInPlace } from '../pool/meta.js';
import { getQuestions, resolveSource } from '../pool/scope.js';
import { modeOf } from './plan.js';

// ======================================================================
// 🏗️ ORDERS — building them (31 Dec 2026)
// Once ordered, a test or BrainFeed session is built here, whether the app is
// open or not. Every batch is stored with the order (paper_orders.built), so
// after a restart another run goes on from there.
//   - Batches of up to 25 questions, section by section. Whatever is missing
//     at the end is tried again twice, with a pause.
//   - AI Labs: all questions, or at most 5% missing (their NEUX come back).
//     More missing: no test, full refund.
//   - BrainFeed: the student gets what was built and pays for that.
//   - `worker` is the run that owns the order. A run that lost it stops: every
//     write below checks it.
// ======================================================================

const BATCH = 25;
const MAX_MISSING_SHARE = 0.05;
const MAX_RUNS = 6;              // an order that keeps crashing the server ends as failed
const HEARTBEAT_MS = 20 * 1000;  // claim_paper_order takes over after 2 minutes without one
const CHECK_MS = 60 * 1000;
const MAX_RUN_MS = 30 * 60 * 1000;
// Pauses before the 2nd and 3rd try, in ms.
const RETRY_PAUSES = (process.env.ORDER_RETRY_PAUSES || '15000,45000').split(',').map(Number);

const BUSY_MESSAGE = "Our question generator is under heavy load right now. Please try again in a few minutes. Your NEUX were not charged.";
const SHORT_MESSAGE = "We could not find enough questions for this. Please try another topic or fewer questions. Your NEUX were not charged.";

const active = new Set(); // workers (runs) of this server
let stopping = false;
class OrderLost extends Error {}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export function startOrder(order) {
  if (!active.has(order.worker)) run(order);
}

async function run(order) {
  const { worker } = order;
  active.add(worker);
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    if (Date.now() - startedAt > MAX_RUN_MS) return; // stuck: let another run have it
    writeOrder(order, { heartbeat_at: new Date().toISOString() }).catch(() => {});
  }, HEARTBEAT_MS);
  try {
    if (order.runs > MAX_RUNS) await failOrder(order, BUSY_MESSAGE);
    else await build(order, startedAt);
  } catch (error) {
    // Not closed (database out of reach, order taken over): recoverOrders picks
    // it up once its heartbeat is 2 minutes old.
    if (!(error instanceof OrderLost)) console.error(`❌ Order ${order.id} stopped:`, error);
  } finally {
    clearInterval(heartbeat);
    active.delete(worker);
  }
}

async function writeOrder(order, fields) {
  const { data, error } = await supabase.from('paper_orders').update(fields)
    .eq('id', order.id).eq('worker', order.worker).eq('status', 'building').select('id');
  if (error) throw error;
  if (!data.length) throw new OrderLost();
}

async function build(order, startedAt) {
  const { steps } = order.request;
  const built = steps.map((_, i) => order.built?.[i] || []);
  const missingOf = (i) => steps[i].count - built[i].length;
  const isMissing = () => steps.some((_, i) => missingOf(i) > 0);
  let sawBusy = false;

  for (let round = 0; round <= RETRY_PAUSES.length && isMissing(); round++) {
    if (round > 0) {
      if (Date.now() - startedAt > MAX_RUN_MS) break;
      console.warn(`🔁 Order ${order.id}: ${steps.reduce((n, _, i) => n + missingOf(i), 0)} question(s) missing, try ${round + 1}`);
      await sleep(RETRY_PAUSES[round - 1]);
      sawBusy = false; // the last try decides what the student is told
    }
    for (let i = 0; i < steps.length; i++) {
      while (missingOf(i) > 0) {
        if (stopping) throw new OrderLost();
        const asked = Math.min(BATCH, missingOf(i));
        let got = 0;
        try {
          const batch = await buildBatch(order, steps[i], asked, built);
          sawBusy = sawBusy || batch.generationFailed;
          got = batch.ids.length;
          built[i].push(...batch.ids);
        } catch (error) {
          console.error(`❌ Order ${order.id}, section ${i + 1}:`, error?.message || error);
          sawBusy = sawBusy || isGeminiBusyError(error);
        }
        if (got) await writeOrder(order, { built, done: built.flat().length, heartbeat_at: new Date().toISOString() });
        if (got < asked) break; // the rest of this section waits for the next try
      }
    }
  }
  await closeOrder(order, built, sawBusy ? BUSY_MESSAGE : SHORT_MESSAGE);
}

async function buildBatch(order, step, count, built) {
  const meta = await getPoolMeta();
  const resolved = await resolveSource(step.source, meta);
  if (!resolved.scope && !resolved.direct) throw new Error(resolved.error);
  const have = [...(order.request.before || []), ...built.flat()];
  const { rows, generationFailed } = await getQuestions({
    resolved, studentId: order.user_id, count, qType: step.type, excludeIds: have,
    avoid: resolved.direct && have.length ? [...(await loadQuestions(have)).values()] : [],
    origin: order.feature, meta
  });
  const known = new Set(have);
  return { ids: shuffleInPlace(rows.map(r => r.id).filter(id => !known.has(id))), generationFailed };
}

const IDS_PER_REQUEST = 100; // the ids travel in the URL
async function loadQuestions(ids) {
  const byId = new Map();
  for (let i = 0; i < ids.length; i += IDS_PER_REQUEST) {
    const { data, error } = await supabase.from('question_pool')
      .select('id, question_text, question_image, options, type, subject, topic, subtopic_id')
      .in('id', ids.slice(i, i + IDS_PER_REQUEST));
    if (error) throw error;
    for (const row of data) byId.set(row.id, row);
  }
  return byId;
}

async function closeOrder(order, built, failMessage) {
  const { steps } = order.request;
  const questions = await loadQuestions(built.flat());
  const kept = built.map(ids => ids.filter(id => questions.has(id))); // a question can be deleted in the meantime
  const countOf = (type) => kept.reduce((n, ids, i) => n + (steps[i].type === type ? ids.length : 0), 0);
  const obj = countOf('Objective');
  const sub = countOf('Subjective');
  const delivered = obj + sub;
  const isAiLabs = order.feature === 'ai_labs';
  const enough = delivered > 0 && (!isAiLabs || (order.total - delivered) <= order.total * MAX_MISSING_SHARE);
  if (!enough) return failOrder(order, failMessage);

  const result = isAiLabs
    ? { test: { question_ids: kept.flat(), structure: assemblePaper(order, kept, questions, await getPoolMeta()) } }
    : { session: order.request.session, before: order.request.before, question_ids: kept.flat() };
  const { data, error } = await supabase.rpc('finish_paper_order', {
    p_order: order.id, p_worker: order.worker, p_obj: obj, p_sub: sub,
    p_obj_price: isAiLabs ? NEUX_PER_OBJECTIVE_QUESTION : BRAINFEED_NEUX_PER_QUESTION,
    p_sub_price: isAiLabs ? NEUX_PER_SUBJECTIVE_QUESTION : BRAINFEED_NEUX_PER_QUESTION,
    p_result: result
  });
  if (error) throw error;
  if (!data) throw new OrderLost();
  console.log(`✅ Order ready: ${order.feature} ref=${order.reference} questions=${delivered}/${order.total} refund=${data.refund} balance=${data.balance}`);
}

async function failOrder(order, message) {
  const { data, error } = await supabase.rpc('fail_paper_order', { p_order: order.id, p_worker: order.worker, p_message: message });
  if (error) throw error;
  if (!data) throw new OrderLost();
  console.warn(`💎 Order failed, NEUX refunded: ${order.feature} ref=${order.reference} user=${order.user_id}`);
}

// The test as TestPortal reads it. It never carries the right answers: they
// come with the submitted attempt (services/attempts.js).
function assemblePaper(order, kept, questions, meta) {
  const { kind, sectionalTiming, steps } = order.request;
  const lists = kept.map((ids, i) => ids.map(id => paperQuestion(questions.get(id), steps[i], meta)));
  const paper = { id: order.reference, title: order.title, questions: kept.flat().length, mode: modeOf(order.request), hasSectionalTiming: sectionalTiming };
  if (kind === 'flat' || kind === 'topic') return { ...paper, time: steps[0].time, questions_list: lists[0] };

  const sections = steps
    .map((s, i) => ({ name: s.name, time: s.time, questions: lists[i] }))
    .filter(s => s.questions.length);
  return { ...paper, time: sections.reduce((t, s) => t + s.time, 0), sections };
}

function paperQuestion(row, step, meta) {
  const chapter = row.subtopic_id ? meta.taxById.get(row.subtopic_id) : null;
  const common = {
    id: row.id,
    type: step.type,
    question: row.question_text,
    ...(row.question_image ? { image: row.question_image } : {}),
    marks: `+${step.marks.toFixed(1)}`,
    subject: chapter ? chapter.subject : row.subject || null,
    topic: chapter ? chapter.subtopic : row.topic || null
  };
  return step.type === 'Subjective'
    ? { ...common, neg: '0', explanation: 'Model marking structure synced.' }
    : { ...common, neg: `-${step.neg.toFixed(2)}`, options: row.options, correct: null, explanation: null };
}

// ---- Restarts ----

let recovering = false;
// Takes over every order that has not moved for 2 minutes.
export async function recoverOrders() {
  if (recovering || stopping) return;
  recovering = true;
  try {
    for (;;) {
      const { data, error } = await supabase.rpc('claim_paper_order', { p_worker: randomUUID() });
      if (error) throw error;
      if (!data?.length) break;
      console.log(`♻️ Order ${data[0].id} goes on (${data[0].done}/${data[0].total}, run ${data[0].runs})`);
      startOrder(data[0]);
    }
  } catch (error) {
    console.error("❌ Unfinished orders could not be checked:", error?.message || error);
  } finally {
    recovering = false;
  }
}

export function watchOrders() {
  recoverOrders();
  setInterval(recoverOrders, CHECK_MS);
}

// This server is being stopped: its orders look old at once, so the next one
// does not have to wait 2 minutes.
export async function releaseOrders() {
  stopping = true;
  if (!active.size) return;
  const { error } = await supabase.from('paper_orders')
    .update({ worker: null, heartbeat_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() })
    .in('worker', [...active]).eq('status', 'building');
  if (error) console.error("❌ Orders could not be released:", error.message);
}
