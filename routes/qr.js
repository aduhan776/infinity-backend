import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { isPlainName } from '../services/filePaths.js';
import { QR_TOKEN_TTL_MS, closeQrToken, createQrToken, qrFolderPath, verifyQrToken } from '../services/qrToken.js';

const router = Router();

// Both become part of a storage path.
const isQuestionOf = (attemptId, questionIndex) => isPlainName(attemptId) && /^\d{1,4}$/.test(String(questionIndex));

// ---------------------------------------------------------------
// Desktop: open a QR window for one question.
// ---------------------------------------------------------------
router.post('/api/qr/create-session', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { attemptId, questionIndex } = req.body;

    if (!isQuestionOf(attemptId, questionIndex)) {
      return res.status(400).json({ success: false, error: "attemptId and questionIndex are required." });
    }

    const expiresAt = Date.now() + QR_TOKEN_TTL_MS;
    const token = createQrToken({ userId: studentId, attemptId, questionIndex, expiresAt });

    res.json({ success: true, token, expiresAt, ttlMs: QR_TOKEN_TTL_MS });

  } catch (error) {
    console.error("❌ QR Create Session Error:", error);
    res.status(500).json({ success: false, error: error.message || "Could not open an upload session." });
  }
});

// ---------------------------------------------------------------
// Phone: check the scanned token is still good (public — the token IS
// the authorisation; there's no logged-in session on this device).
// ---------------------------------------------------------------
router.post('/api/qr/verify', async (req, res) => {
  const payload = verifyQrToken(req.body?.token);
  if (!payload) {
    return res.status(401).json({ success: false, expired: true, error: "This upload session has expired. Reopen the QR code on your computer." });
  }
  res.json({ success: true, questionIndex: payload.q, expiresAt: payload.e });
});

// ---------------------------------------------------------------
// Either device: end the session now rather than waiting out the clock.
// Pressing "Finish Uploading" on the phone should close the window on the
// desktop and vice versa, so both sides call this and both sides notice
// within one poll. No auth needed — holding the token is what proves you
// were part of this session, and closing it can only ever end your own.
// ---------------------------------------------------------------
router.post('/api/qr/close', async (req, res) => {
  const token = req.body?.token;
  const payload = verifyQrToken(token);

  // Already expired or already closed — nothing left to do, and from the
  // caller's point of view the outcome is the same.
  if (!payload) {
    return res.json({ success: true, alreadyClosed: true });
  }

  closeQrToken(token, payload.e);
  res.json({ success: true });
});

// ---------------------------------------------------------------
// Phone: get a one-shot signed URL and upload straight to Storage.
// ---------------------------------------------------------------
router.post('/api/qr/signed-upload', async (req, res) => {
  try {
    const { token, fileName, } = req.body || {};
    const payload = verifyQrToken(token);
    if (!payload) {
      return res.status(401).json({ success: false, expired: true, error: "This upload session has expired. Reopen the QR code on your computer." });
    }

    const safeName = String(fileName || 'photo.jpg').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
    const path = `${qrFolderPath(payload.u, payload.a)}/${payload.q}_${Date.now()}_${safeName}`;

    const { data, error } = await supabase.storage
      .from('subjective-uploads')
      .createSignedUploadUrl(path);

    if (error) throw error;

    res.json({ success: true, path, signedUrl: data.signedUrl, uploadToken: data.token });

  } catch (error) {
    console.error("❌ QR Signed Upload Error:", error);
    res.status(500).json({ success: false, error: error.message || "Could not prepare the upload." });
  }
});

// ---------------------------------------------------------------
// Desktop: poll for whatever the phone has sent for this question.
// ---------------------------------------------------------------
router.post('/api/qr/list', requireAuth, async (req, res) => {
  try {
    const studentId = req.verifiedUserId; // ✅ server-verified
    const { attemptId, questionIndex, token } = req.body;

    if (!isQuestionOf(attemptId, questionIndex)) {
      return res.status(400).json({ success: false, error: "attemptId and questionIndex are required." });
    }

    // If the phone pressed "Finish Uploading", the desktop learns about it
    // here, on its next poll, and closes its own window to match.
    const sessionEnded = token ? !verifyQrToken(token) : false;

    const folder = qrFolderPath(studentId, attemptId);
    const { data: entries, error } = await supabase.storage
      .from('subjective-uploads')
      .list(folder, { limit: 100, sortBy: { column: 'created_at', order: 'asc' } });

    // An empty folder reads back as an error on some storage versions —
    // treat "nothing there yet" as simply no files rather than a failure.
    if (error) {
      return res.json({ success: true, files: [], sessionEnded });
    }

    const prefix = `${questionIndex}_`;
    const matching = (entries || []).filter(e => e.name && e.name.startsWith(prefix));

    const files = await Promise.all(matching.map(async (entry) => {
      const path = `${folder}/${entry.name}`;
      const { data: signed } = await supabase.storage
        .from('subjective-uploads')
        .createSignedUrl(path, 600);
      return {
        path,
        name: entry.name.replace(new RegExp(`^${questionIndex}_\\d+_`), ''),
        mimeType: entry.metadata?.mimetype || 'image/jpeg',
        url: signed?.signedUrl || null
      };
    }));

    res.json({ success: true, files, sessionEnded });

  } catch (error) {
    console.error("❌ QR List Error:", error);
    res.status(500).json({ success: false, error: error.message || "Could not check for uploads." });
  }
});

export default router;
