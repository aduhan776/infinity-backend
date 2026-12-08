import '../config/env.js'; // loads .env before process.env is read below
import crypto from 'crypto';

// ======================================================================
// 📱 QR PHONE-UPLOAD FLOW
// Writing a handwritten answer and then getting a photo of it onto a
// desktop is awkward, so the subjective question panel offers a QR code:
// scan it with a phone, shoot the answer, and the photo appears on the
// desktop alongside anything uploaded there directly.
//
// The phone is NOT logged in — all it carries is the token from the QR
// code. That token is a signed string (user id + attempt + question index
// + expiry, HMAC-signed), so it verifies on its own without any lookup,
// and no session/upload tables are needed. It's deliberately short-lived:
// the desktop opens a 3-minute window, and both screens count down the
// same clock. Expired simply means "reopen the QR" — which also sidesteps
// any question of how long a test runs or how long it sits paused.
//
// Uploads go straight from the phone to Supabase Storage using a signed
// upload URL, so image bytes never pass through this server.
// ======================================================================

export const QR_TOKEN_TTL_MS = 3 * 60 * 1000; // 3 minutes

// Tokens closed early by "Finish Uploading" on either device. The token
// itself is self-contained (nothing to revoke in a table), so ending a
// session before its expiry needs this small in-memory note — the same
// approach the double-submit guard uses. Entries are dropped once the
// token would have expired anyway, so this can't grow unbounded.
const closedQrTokens = new Map(); // token -> expiry timestamp

export function closeQrToken(token, expiresAt) {
  closedQrTokens.set(token, expiresAt);
  // Opportunistic cleanup of anything already past its natural expiry.
  const now = Date.now();
  for (const [t, exp] of closedQrTokens) {
    if (exp < now) closedQrTokens.delete(t);
  }
}

function isQrTokenClosed(token) {
  return closedQrTokens.has(token);
}
const QR_TOKEN_SECRET = process.env.QR_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;

function base64UrlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signQrPayload(payloadStr) {
  return crypto.createHmac('sha256', QR_TOKEN_SECRET).update(payloadStr).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createQrToken({ userId, attemptId, questionIndex, expiresAt }) {
  const payloadStr = base64UrlEncode(JSON.stringify({ u: userId, a: attemptId, q: questionIndex, e: expiresAt }));
  return `${payloadStr}.${signQrPayload(payloadStr)}`;
}

// Returns the decoded payload, or null if the token is malformed, tampered
// with, or past its expiry.
export function verifyQrToken(token) {
  try {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const [payloadStr, signature] = token.split('.');
    if (!payloadStr || !signature) return null;

    const expected = signQrPayload(payloadStr);
    // Constant-time compare so a wrong token can't be guessed by timing.
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;

    const payload = JSON.parse(base64UrlDecode(payloadStr));
    if (!payload?.u || !payload?.a || payload.q === undefined || !payload?.e) return null;
    if (Date.now() > payload.e) return null;
    // Finished early from either device — treat exactly like expired.
    if (isQrTokenClosed(token)) return null;

    return payload;
  } catch {
    return null;
  }
}

// Where a QR-uploaded file lives. Kept in its own `qr/` subfolder so the
// desktop can list just these without touching the files written at submit
// time, which use a different naming scheme in the same attempt folder.
export function qrFolderPath(userId, attemptId) {
  return `${userId}/${attemptId}/qr`;
}
