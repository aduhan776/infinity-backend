import '../config/env.js'; // loads .env before process.env is read below
import { createClient } from '@supabase/supabase-js';

// 🔑 SUPABASE SERVICE ROLE CLIENT
// This client uses the service_role key, which BYPASSES all Row Level Security.
// This is intentional and safe here because:
//   1. This client only ever lives on the backend server, never sent to the browser.
//   2. question_pool and attempts_ledger have RLS enabled with ZERO policies —
//      meaning the frontend (using its anon/authenticated key) cannot touch them at all.
//      This backend is the ONLY door into those two tables.
//   3. Answer-hiding (correct_option_index, correct_answer, explanation) is enforced
//      here in code before sending any response to the frontend — not by RLS,
//      since RLS can only block/allow whole rows, not individual columns.
export const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
