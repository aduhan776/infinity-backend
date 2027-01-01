import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { createPerMinuteRateLimit } from '../middleware/rateLimit.js';
import { deleteAccount, whyNotDelete } from '../services/deleteAccount.js';
import { UUID_RE } from '../services/textUtils.js';

// ======================================================================
// 🗑️ DELETE ACCOUNT
//   POST /api/account/delete            the student deletes the own account
//   GET  /api/admin/refunds-due         payments that arrived after the
//                                       account was deleted
//   POST /api/admin/refunds-due/done    the admin has paid one back (in the
//                                       Razorpay dashboard, not here)
// ======================================================================

const router = Router();

// body: { confirm: "DELETE" }
router.post('/api/account/delete', requireAuth, createPerMinuteRateLimit('account-delete', 5), async (req, res) => {
  const userId = req.verifiedUserId;
  try {
    if (req.body?.confirm !== 'DELETE') return res.status(400).json({ success: false, error: 'Please type DELETE to confirm.' });
    const refusal = await whyNotDelete(userId);
    if (refusal) return res.status(refusal.status).json({ success: false, error: refusal.error });
    await deleteAccount(userId);
    console.log('🗑️ Account deleted by its owner');
    res.json({ success: true });
  } catch (error) {
    console.error(`❌ Account ${userId} could not be deleted:`, error);
    res.status(500).json({ success: false, error: 'Your account could not be deleted. Please try again.' });
  }
});

router.get('/api/admin/refunds-due', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('payments')
      .select('id, razorpay_payment_id, razorpay_order_id, amount_paise, updated_at')
      .eq('status', 'refund_due').order('updated_at');
    if (error) throw error;
    res.json({ success: true, payments: data });
  } catch (error) {
    console.error('❌ Refunds due error:', error);
    res.status(500).json({ success: false, error: 'Could not load the refunds.' });
  }
});

router.post('/api/admin/refunds-due/done', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = String(req.body?.id || '');
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, error: 'Payment not found.' });
    const { error } = await supabase.from('payments')
      .update({ status: 'refunded', updated_at: new Date().toISOString() })
      .eq('id', id).eq('status', 'refund_due');
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error('❌ Refund done error:', error);
    res.status(500).json({ success: false, error: 'Could not save this. Please try again.' });
  }
});

export default router;
