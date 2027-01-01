import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { getNeuxBalance } from '../services/neux.js';
import { RAZORPAY_ENABLED, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, hmacSha256Hex, loadActivePacks, razorpayCreateOrder, safeEqualHex } from '../services/razorpay.js';
import crypto from 'crypto';

const router = Router();

// ======================================================================
// 🎯 ROUTE (NEW): COMBINED CREDIT BALANCES
// One place for every feature's balance, so each page doesn't need its own
// endpoint (and the future recharge screen can read both at once).
// ======================================================================
router.get('/api/credits', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified

    const neuxBalance = await getNeuxBalance(studentId);

    res.json({ success: true, neuxBalance });

  } catch (error) {
    console.error("❌ Credits Fetch Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to fetch credits." });
  }
});

const rateLimitCreateOrder = createPerMinuteRateLimit('payments-create-order', 10);
const rateLimitVerifyPayment = createPerMinuteRateLimit('payments-verify', 20);
// GET /api/packs — what the recharge page shows.
router.get('/api/packs', requireAuth, async (req, res) => {
  try {
    const packs = await loadActivePacks();
    res.json({
      success: true,
      enabled: RAZORPAY_ENABLED,
      packs: packs.map(p => p.is_custom
        ? { code: p.code, name: p.name, isCustom: true, minInr: p.min_inr, maxInr: p.max_inr, neuxPerInr: p.neux_per_inr }
        : { code: p.code, name: p.name, isCustom: false, priceInr: p.price_inr, neux: p.neux })
    });
  } catch (error) {
    console.error('❌ Packs Fetch Error:', error);
    res.status(500).json({ success: false, error: 'Could not load recharge packs.' });
  }
});

// POST /api/payments/create-order  { packCode, customAmountInr? }
router.post('/api/payments/create-order', requireAuth, rateLimitCreateOrder, async (req, res) => {
  try {
    if (!RAZORPAY_ENABLED) {
      return res.status(503).json({ success: false, error: 'Recharge is not available right now.' });
    }
    const userId = req.verifiedUserId; // ✅ server-verified
    const packCode = String(req.body?.packCode || '').trim();

    const packs = await loadActivePacks();
    const pack = packs.find(p => p.code === packCode);
    if (!pack) return res.status(400).json({ success: false, error: 'This pack is not available.' });

    let priceInr, neux;
    if (pack.is_custom) {
      const amount = Number(req.body?.customAmountInr);
      if (!Number.isInteger(amount) || amount < pack.min_inr || amount > pack.max_inr) {
        return res.status(400).json({ success: false, error: `Enter a whole amount between ₹${pack.min_inr} and ₹${pack.max_inr}.` });
      }
      priceInr = amount;
      neux = amount * pack.neux_per_inr;
    } else {
      priceInr = pack.price_inr;
      neux = pack.neux;
    }
    const amountPaise = priceInr * 100;

    const receipt = `neux_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`; // ≤ 40 chars
    const order = await razorpayCreateOrder({
      amountPaise,
      receipt,
      notes: { user_id: userId, pack_code: pack.code, neux: String(neux) }
    });

    const { error: insertErr } = await supabase.from('payments').insert({
      user_id: userId,
      razorpay_order_id: order.id,
      pack_code: pack.code,
      amount_paise: amountPaise,
      currency: 'INR',
      neux,
      status: 'created'
    });
    if (insertErr) throw insertErr;

    res.json({
      success: true,
      keyId: RAZORPAY_KEY_ID,
      orderId: order.id,
      amountPaise,
      currency: 'INR',
      neux,
      packName: pack.name
    });
  } catch (error) {
    console.error('❌ Create Order Error:', error);
    res.status(500).json({ success: false, error: 'Could not start the payment. Please try again.' });
  }
});

// POST /api/payments/verify  { razorpay_order_id, razorpay_payment_id, razorpay_signature }
// Called by the browser right after Checkout succeeds, so NEUX shows up instantly.
router.post('/api/payments/verify', requireAuth, rateLimitVerifyPayment, async (req, res) => {
  try {
    if (!RAZORPAY_ENABLED) {
      return res.status(503).json({ success: false, error: 'Recharge is not available right now.' });
    }
    const userId = req.verifiedUserId; // ✅ server-verified
    const orderId = String(req.body?.razorpay_order_id || '');
    const paymentId = String(req.body?.razorpay_payment_id || '');
    const signature = String(req.body?.razorpay_signature || '');
    if (!orderId || !paymentId || !signature) {
      return res.status(400).json({ success: false, error: 'Missing payment details.' });
    }

    const { data: payment, error: readErr } = await supabase
      .from('payments')
      .select('user_id, status')
      .eq('razorpay_order_id', orderId)
      .maybeSingle();
    if (readErr) throw readErr;
    if (!payment || payment.user_id !== userId) {
      return res.status(404).json({ success: false, error: 'Payment not found.' });
    }

    const expected = hmacSha256Hex(RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`);
    if (!safeEqualHex(expected, signature)) {
      console.warn(`⚠️ Payment signature mismatch: user=${userId} order=${orderId}`);
      return res.status(400).json({ success: false, error: 'Payment could not be verified.' });
    }

    const { data: rows, error: rpcErr } = await supabase.rpc('credit_payment', {
      p_order_id: orderId,
      p_payment_id: paymentId
    });
    if (rpcErr) throw rpcErr;
    const row = Array.isArray(rows) ? rows[0] : rows;
    console.log(`💳 Payment verified: user=${userId} order=${orderId} credited=${!!row?.credited}`);

    res.json({ success: true, credited: !!row?.credited, neuxBalance: Number(row?.balance) || 0 });
  } catch (error) {
    console.error('❌ Verify Payment Error:', error);
    res.status(500).json({ success: false, error: 'Payment received but we could not update your NEUX yet. It will be added shortly.' });
  }
});

// POST /api/payments/webhook — called by Razorpay's servers (no user login).
// Trust comes only from the X-Razorpay-Signature over the raw body.
router.post('/api/payments/webhook', async (req, res) => {
  try {
    if (!RAZORPAY_WEBHOOK_SECRET) {
      console.warn('⚠️ Razorpay webhook received but RAZORPAY_WEBHOOK_SECRET is not set — ignored.');
      return res.status(503).json({ ok: false });
    }
    const signature = String(req.headers['x-razorpay-signature'] || '');
    const raw = req.rawBody;
    if (!raw || !safeEqualHex(hmacSha256Hex(RAZORPAY_WEBHOOK_SECRET, raw), signature)) {
      console.warn('⚠️ Razorpay webhook with a bad signature — ignored.');
      return res.status(400).json({ ok: false });
    }

    const event = String(req.body?.event || '');
    const pay = req.body?.payload?.payment?.entity || {};
    const orderId = String(pay.order_id || req.body?.payload?.order?.entity?.id || '');
    const paymentId = String(pay.id || '');
    if (!orderId) return res.json({ ok: true }); // not one of our orders

    const { data: payment, error: readErr } = await supabase
      .from('payments')
      .select('amount_paise, status')
      .eq('razorpay_order_id', orderId)
      .maybeSingle();
    if (readErr) throw readErr;
    if (!payment) return res.json({ ok: true }); // unknown order — nothing to do

    if (event === 'payment.captured' || event === 'order.paid') {
      if (Number(pay.amount) && Number(pay.amount) !== Number(payment.amount_paise)) {
        console.error(`❌ Webhook amount mismatch for ${orderId}: paid=${pay.amount} expected=${payment.amount_paise} — NOT credited.`);
        return res.json({ ok: true });
      }
      const { data: rows, error: rpcErr } = await supabase.rpc('credit_payment', {
        p_order_id: orderId,
        p_payment_id: paymentId || null
      });
      if (rpcErr) throw rpcErr;
      const row = Array.isArray(rows) ? rows[0] : rows;
      console.log(`💳 Webhook ${event}: order=${orderId} credited=${!!row?.credited}`);
      // balance null = the account is deleted. Money that arrived after that is
      // marked refund_due and shown to the admin (routes/account.js).
      if (row && row.balance === null) console.warn(`💸 Webhook for a deleted account: order=${orderId}`);
    } else if (event === 'payment.failed') {
      if (payment.status === 'created') {
        await supabase.from('payments')
          .update({ status: 'failed', razorpay_payment_id: paymentId || null, updated_at: new Date().toISOString() })
          .eq('razorpay_order_id', orderId)
          .eq('status', 'created');
      }
      console.log(`💳 Webhook payment.failed: order=${orderId}`);
    }

    res.json({ ok: true });
  } catch (error) {
    console.error('❌ Razorpay Webhook Error:', error);
    res.status(500).json({ ok: false }); // Razorpay will retry
  }
});

export default router;
