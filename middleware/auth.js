import { supabase } from '../lib/supabase.js';

// 🛡️ AUTH VERIFICATION MIDDLEWARE
// This replaces trusting a client-sent `studentId` in the request body.
// Frontend must send: Authorization: Bearer <supabase_session_access_token>
// This middleware verifies that token with Supabase itself, and only then
// sets req.verifiedUserId to the REAL user id — which the rest of the route
// handler must use instead of req.body.studentId.
export async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token) {
      return res.status(401).json({ success: false, error: "Login required (missing auth token)." });
    }

    // Ask Supabase: "who does this token actually belong to?"
    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data?.user) {
      return res.status(401).json({ success: false, error: "Invalid or expired session. Please log in again." });
    }

    // This is now the ONLY source of truth for user identity in this request.
    req.verifiedUserId = data.user.id;
    next();
  } catch (err) {
    console.error("Auth middleware error:", err);
    return res.status(401).json({ success: false, error: "Authentication check failed." });
  }
}

// 🛡️ ADMIN CHECK — use AFTER requireAuth.
// Reads profiles.is_admin for the verified user straight from the DB (service
// role). Nothing the browser sends is trusted; users cannot edit is_admin
// themselves (profiles column lock, 7 Dec). Not cached, so turning is_admin
// off takes effect on the very next request.
export async function requireAdmin(req, res, next) {
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('is_admin')
      .eq('id', req.verifiedUserId)
      .maybeSingle();
    if (error) throw error;
    if (data?.is_admin !== true) {
      return res.status(403).json({ success: false, error: "Admins only." });
    }
    next();
  } catch (err) {
    console.error("Admin check error:", err);
    return res.status(500).json({ success: false, error: "Admin check failed." });
  }
}
