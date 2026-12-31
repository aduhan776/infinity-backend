import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { getNeuxBalance } from '../services/neux.js';
import { startOrder } from '../services/orders/build.js';
import { planAiLabsOrder, planBrainfeedOrder } from '../services/orders/plan.js';
import { UUID_RE } from '../services/textUtils.js';
import { buildBrainfeedSessionLabel } from './brainfeed.js';

const router = Router();

// What the page gets to see of an order.
function orderView(o) {
  const { steps, skipped = [], session, more } = o.request;
  const at = steps.findIndex((s, i) => (o.built?.[i]?.length || 0) < s.count);
  const section = at === -1 ? steps.length - 1 : at;
  return {
    id: o.id,
    feature: o.feature,
    status: o.status, // building | ready | failed
    title: o.title,
    testId: o.feature === 'ai_labs' ? o.reference : null,
    sessionId: session || null,
    isMore: !!more,
    total: o.total,
    done: o.done,
    section: { no: section + 1, of: steps.length, name: steps[section].name },
    missing: o.status === 'ready' ? o.total - o.delivered : 0,
    refundedNeux: o.refunded_neux,
    skipped,
    message: o.message,
    seen: !!o.seen_at,
    createdAt: o.created_at,
    finishedAt: o.finished_at
  };
}

// Charges, stores the order and answers at once; the building goes on without
// the page. The same press sent twice, or a second order while one is being
// built, returns the order that is already there (created: false), no charge.
async function placeOrder(res, userId, plan) {
  if (plan.error) return res.status(plan.status).json({ success: false, error: plan.error });
  const { data, error } = await supabase.rpc('create_paper_order', {
    p_user: userId, p_feature: plan.feature, p_reference: plan.reference, p_client_key: plan.clientKey, p_title: plan.title,
    p_request: plan.request, p_total: plan.total, p_amount: plan.amount, p_obj: plan.obj, p_sub: plan.sub, p_worker: randomUUID()
  });
  if (error) {
    if (/INSUFFICIENT_NEUX|NO_WALLET/.test(error.message)) {
      const available = await getNeuxBalance(userId);
      const what = plan.feature === 'brainfeed' ? 'a BrainFeed session' : 'this AI Labs test';
      return res.status(402).json({
        success: false, insufficientCredits: true, available, required: plan.amount,
        error: `You need ${plan.amount} NEUX for ${what} — you have ${available}.`
      });
    }
    if (/RESERVATION_CLOSED/.test(error.message)) {
      return res.status(409).json({ success: false, error: "This session was cancelled and refunded. Please start it again." });
    }
    throw error;
  }
  const { data: order, error: readError } = await supabase.from('paper_orders').select('*').eq('id', data.id).single();
  if (readError) throw readError;
  if (data.created) startOrder(order);
  res.json({ success: true, created: data.created, order: orderView(order), neuxBalance: data.balance });
}

const orderLimit = createPerMinuteRateLimit('orders', 10);
const fail = (res, what, error) => {
  console.error(`❌ ${what}:`, error);
  res.status(500).json({ success: false, error: "Something went wrong on our side. Please try again." });
};

// ======================================================================
// 🧾 ORDER AN AI LABS TEST — POST /api/orders/ai-labs
// { clientKey: uuid, kind: 'standard'|'sections'|'flat'|'topic', title, sectionalTiming?,
//   sections: [{ name, time, count, type, marks, neg, ...source }] }  (source: services/pool/scope.js)
// flat and topic have exactly one section.
// ======================================================================
router.post('/api/orders/ai-labs', requireAuth, orderLimit, async (req, res) => {
  try {
    await placeOrder(res, req.verifiedUserId, await planAiLabsOrder(req.body || {}));
  } catch (error) {
    fail(res, 'AI Labs Order Error', error);
  }
});

// ======================================================================
// 🧾 ORDER A BRAINFEED SESSION — POST /api/orders/brainfeed
// { sessionId: uuid, target: source, client: { exam, subjectSection, subject, examPick, topicOption },
//   more?: true, before?: [ids already in the session] }
// ======================================================================
router.post('/api/orders/brainfeed', requireAuth, orderLimit, async (req, res) => {
  try {
    const body = req.body || {};
    const { exam, subjectSection, subject } = body.client || {};
    const label = buildBrainfeedSessionLabel(exam, subjectSection, subject).slice(0, 200);
    await placeOrder(res, req.verifiedUserId, await planBrainfeedOrder(req.verifiedUserId, body, label));
  } catch (error) {
    fail(res, 'BrainFeed Order Error', error);
  }
});

// ======================================================================
// 🔔 THE STUDENT'S ORDERS — GET /api/orders
// Progress of what is being built and the list behind the bell.
// ======================================================================
router.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const [list, neuxBalance] = await Promise.all([
      supabase.from('paper_orders').select('*').eq('user_id', req.verifiedUserId).order('created_at', { ascending: false }).limit(20),
      getNeuxBalance(req.verifiedUserId)
    ]);
    if (list.error) throw list.error;
    res.json({ success: true, orders: list.data.map(orderView), neuxBalance });
  } catch (error) {
    fail(res, 'Orders Read Error', error);
  }
});

// POST /api/orders/seen { ids } — these notifications were opened or read.
router.post('/api/orders/seen', requireAuth, async (req, res) => {
  try {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter(id => UUID_RE.test(String(id))).slice(0, 50);
    if (ids.length) {
      const { error } = await supabase.from('paper_orders').update({ seen_at: new Date().toISOString() })
        .in('id', ids).eq('user_id', req.verifiedUserId).neq('status', 'building').is('seen_at', null);
      if (error) throw error;
    }
    res.json({ success: true });
  } catch (error) {
    fail(res, 'Orders Seen Error', error);
  }
});

export default router;
