import { supabase } from '../lib/supabase.js';

// 💎 NEUX WALLET
// Every paid feature spends from one balance: public.wallets.neux_balance.
// (profiles.brainfeed_credits / profiles.ai_labs_credits are legacy and are
// no longer read or written.)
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
// Ordering a test or a BrainFeed session charges its whole price at once and
// opens a reservation (create_paper_order → reserve_neux), before any question
// is made. When it is built, finish_paper_order settles the reservation: the
// NEUX of missing questions go back. If it cannot be built, fail_paper_order
// gives back everything, exactly once. Each of these is one database
// transaction that locks the wallet row. The browser never decides whether it
// is charged.
// ----------------------------------------------------------------------
export const BRAINFEED_QUESTIONS_PER_SESSION = 15;
// The session price spread over its questions: the student pays only for the
// questions they got.
export const BRAINFEED_NEUX_PER_QUESTION = Math.floor(NEUX_PER_BRAINFEED_SESSION / BRAINFEED_QUESTIONS_PER_SESSION);
