import '../config/env.js'; // loads .env before process.env is read below
import { supabase } from '../lib/supabase.js';
import crypto from 'crypto';

// ======================================================================
// 💳 RAZORPAY — BUY NEUX (website only; the app stays consumption-only)
// Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET (API keys) and
//      RAZORPAY_WEBHOOK_SECRET (set when the webhook is added in Razorpay).
// Flow: create-order (price always from credit_packs, never from the browser)
//       → Razorpay Checkout in the browser → verify (signature) → NEUX added.
//       The webhook is the backup if the browser never comes back.
//       credit_payment() adds NEUX exactly once per order, so verify +
//       webhook (or a repeated webhook) can never double-credit.
// ======================================================================
export const RAZORPAY_KEY_ID = String(process.env.RAZORPAY_KEY_ID || '').trim();
export const RAZORPAY_KEY_SECRET = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
export const RAZORPAY_WEBHOOK_SECRET = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
export const RAZORPAY_ENABLED = !!(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET);
console.log(RAZORPAY_ENABLED
  ? `💳 Razorpay: ${RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'LIVE' : 'test'} keys loaded | webhook secret: ${RAZORPAY_WEBHOOK_SECRET ? 'set' : 'NOT set'}`
  : '💳 Razorpay: keys missing — recharge is disabled');

export function hmacSha256Hex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}
export function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

export async function razorpayCreateOrder({ amountPaise, receipt, notes }) {
  const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
  const resp = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.id) {
    throw new Error(`Razorpay order failed (${resp.status}): ${data?.error?.description || 'unknown error'}`);
  }
  return data;
}

// Active packs, cheapest first. Custom row carries its limits and rate.
export async function loadActivePacks() {
  const { data, error } = await supabase
    .from('credit_packs')
    .select('code, name, price_inr, neux, is_custom, min_inr, max_inr, neux_per_inr, sort_order')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });
  if (error) throw error;
  return data || [];
}
