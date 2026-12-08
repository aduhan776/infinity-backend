import dotenv from 'dotenv';

dotenv.config();

// 🚨 1. FAIL-FAST STARTUP LAYER
if (!process.env.GEMINI_API_KEY) {
  console.error("❌ CRITICAL BOOT FAILURE: GEMINI_API_KEY environment variable is missing inside backend .env file!");
  process.exit(1);
}
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("❌ CRITICAL BOOT FAILURE: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing inside backend .env file!");
  process.exit(1);
}
