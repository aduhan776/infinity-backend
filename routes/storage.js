import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { isOwnFile } from '../services/filePaths.js';

const router = Router();

// ======================================================================
// 🎯 ROUTE (NEW): SIGNED URLS FOR PRIVATE SUBJECTIVE UPLOADS
// The 'subjective-uploads' Storage bucket is private (handwritten answer
// sheets are personal student content). AnalysisPortal only has the
// storage PATH (e.g. "{user_id}/{attemptId}/{q}_{i}_{name}") — it can't
// render that directly, so it asks this route for a short-lived signed
// URL. Ownership check: the path's first segment must equal the verified
// user's own id, since paths are always written as {user_id}/... — this
// stops one student from requesting another student's image path.
// ======================================================================
router.post('/api/storage/signed-url', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { path } = req.body;

    if (!path || typeof path !== 'string') {
      return res.status(400).json({ success: false, error: "path is required." });
    }

    if (!isOwnFile(path, studentId)) {
      return res.status(403).json({ success: false, error: "This file does not belong to you." });
    }

    const { data, error } = await supabase
      .storage
      .from('subjective-uploads')
      .createSignedUrl(path, 60 * 10); // 10 minutes — plenty for viewing in AnalysisPortal

    if (error && /not.?found/i.test(error.message)) {
      return res.status(404).json({ success: false, error: "This photo is not stored any more. Your marks and your analysis stay as they are." });
    }
    if (error) throw error;

    res.json({ success: true, signedUrl: data.signedUrl });

  } catch (error) {
    console.error("❌ Signed URL Generation Error:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to generate signed URL." });
  }
});

export default router;
