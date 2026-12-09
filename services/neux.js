import { supabase } from '../lib/supabase.js';

// 💎 NEUX WALLET
// Every paid feature spends from one balance: public.wallets.neux_balance.
// (profiles.brainfeed_credits / profiles.ai_labs_credits are legacy and are
// no longer read or written.) Spending goes through the spend_neux RPC,
// which is atomic and writes the credit_transactions ledger row itself.
export const NEUX_PER_BRAINFEED_SESSION = 15;
export const NEUX_PER_OBJECTIVE_QUESTION = 1;
export const NEUX_PER_SUBJECTIVE_QUESTION = 2;

// Current NEUX balance. A user with no wallet row has 0.
export async function getNeuxBalance(userId) {
  const { data, error } = await supabase
    .from('wallets')
    .select('neux_balance')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data?.neux_balance || 0;
}

// ----------------------------------------------------------------------
// 🔒 RESERVATIONS — how every paid question is charged
// The server charges BEFORE any question is made (reserve_neux), for a
// whole "paper" identified by a reference (BrainFeed: the session /
// Load More batch; AI Labs: the test id). Each get-questions call then
// takes question slots from that reservation (claim_reservation), so a
// charge never covers more questions than were paid for. If generation
// fails, the server refunds the whole reservation (refund_reservation),
// exactly once. All three run as single database transactions that lock
// the wallet row, so two tabs at once cannot both pass on one balance.
// The client never decides whether it is charged.
// ----------------------------------------------------------------------
export const BRAINFEED_QUESTIONS_PER_SESSION = 15;
// Used to refund a BrainFeed session that came back with fewer questions:
// the student pays only for the questions they got.
export const BRAINFEED_NEUX_PER_QUESTION = Math.floor(NEUX_PER_BRAINFEED_SESSION / BRAINFEED_QUESTIONS_PER_SESSION);

const RESERVATION_REASONS = [
  'INSUFFICIENT_NEUX', 'NO_WALLET', 'RESERVATION_CLOSED',
  'RESERVATION_EXCEEDED', 'NO_RESERVATION', 'INVALID_COUNTS'
];
const reasonOf = (error) => RESERVATION_REASONS.find(r => (error?.message || '').includes(r)) || null;

// → { ok: true, created, balance, objLeft, subLeft }
// → { ok: false, reason, balance }   (known business reasons; anything else is thrown)
export async function reserveNeux({ userId, feature, reference, label, amount, obj, sub }) {
  const { data, error } = await supabase.rpc('reserve_neux', {
    p_user: userId, p_feature: feature, p_reference: reference, p_label: label,
    p_amount: amount, p_obj: obj, p_sub: sub
  });
  if (error) {
    const reason = reasonOf(error);
    if (!reason) throw error;
    return { ok: false, reason, balance: await getNeuxBalance(userId) };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { ok: true, created: !!row?.created, balance: Number(row?.balance) || 0, objLeft: row?.obj_left ?? 0, subLeft: row?.sub_left ?? 0 };
}

// Takes (positive) or gives back (negative) question slots.
// → { ok: true, objLeft, subLeft } | { ok: false, reason }
export async function claimReservation({ userId, feature, reference, obj, sub }) {
  const { data, error } = await supabase.rpc('claim_reservation', {
    p_user: userId, p_feature: feature, p_reference: reference, p_obj: obj, p_sub: sub
  });
  if (error) {
    const reason = reasonOf(error);
    if (!reason) throw error;
    return { ok: false, reason };
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { ok: true, objLeft: row?.obj_left ?? 0, subLeft: row?.sub_left ?? 0 };
}

// Refunds the whole reservation once. → { refunded, balance }
export async function refundReservation({ userId, feature, reference, label }) {
  const { data, error } = await supabase.rpc('refund_reservation', {
    p_user: userId, p_feature: feature, p_reference: reference, p_label: label || null
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return { refunded: !!row?.refunded, balance: Number(row?.balance) || 0 };
}

// Remembers that the server itself saw this paper fail or come back short.
// Only then may the frontend ask for a refund (/api/ailabs/release-paper).
export async function markReservationFailed({ userId, feature, reference }) {
  const { error } = await supabase
    .from('neux_reservations')
    .update({ failure_seen: true, updated_at: new Date().toISOString() })
    .eq('user_id', userId).eq('feature', feature).eq('reference', reference);
  if (error) throw error;
}

// Closes a reservation at what was actually delivered and refunds the
// unused slots (prices from this file, never from the client).
// Safe to call more than once. → { refund, balance }
export async function settleReservation({ userId, feature, reference }) {
  const { data, error } = await supabase.rpc('settle_reservation', {
    p_user: userId, p_feature: feature, p_reference: reference,
    // BrainFeed: the session price spread over its questions (15 NEUX / 15 = 1 each).
    p_obj_price: feature === 'brainfeed' ? BRAINFEED_NEUX_PER_QUESTION : NEUX_PER_OBJECTIVE_QUESTION,
    p_sub_price: feature === 'brainfeed' ? BRAINFEED_NEUX_PER_QUESTION : NEUX_PER_SUBJECTIVE_QUESTION
  });
  if (error) {
    if (reasonOf(error) === 'NO_RESERVATION') return { refund: 0, balance: await getNeuxBalance(userId) };
    throw error;
  }
  const row = Array.isArray(data) ? data[0] : data;
  return { refund: Number(row?.refund) || 0, balance: Number(row?.balance) || 0 };
}

export async function getReservation({ userId, feature, reference }) {
  const { data, error } = await supabase
    .from('neux_reservations')
    .select('amount, obj_reserved, sub_reserved, obj_served, sub_served, status, failure_seen')
    .eq('user_id', userId).eq('feature', feature).eq('reference', reference)
    .maybeSingle();
  if (error) throw error;
  return data;
}
