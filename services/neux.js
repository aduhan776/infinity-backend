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

// Charges `amount` NEUX via spend_neux.
//   → { ok: true, balance }                                   charged (or, with once=true, already charged before)
//   → { ok: false, reason: 'INSUFFICIENT_NEUX'|'NO_WALLET', balance }
// Any other failure is thrown.
export async function spendNeux({ userId, amount, feature, reference, label, once }) {
  const { data, error } = await supabase.rpc('spend_neux', {
    p_user: userId,
    p_amount: amount,
    p_feature: feature,
    p_reference: reference,
    p_label: label,
    p_once: !!once
  });
  if (error) {
    const msg = error.message || '';
    const reason = msg.includes('INSUFFICIENT_NEUX') ? 'INSUFFICIENT_NEUX'
      : msg.includes('NO_WALLET') ? 'NO_WALLET'
      : null;
    if (!reason) throw error;
    return { ok: false, reason, balance: await getNeuxBalance(userId) };
  }
  return { ok: true, balance: Number(data) || 0 };
}
