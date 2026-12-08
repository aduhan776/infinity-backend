import '../config/env.js'; // loads .env before process.env is read below
import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import { sanitizeJsonEscapes } from '../services/textUtils.js';

export const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// 🤖 GEMINI MODELS — switch from Render env, no code change needed.
//   GEMINI_MODEL           main model for every Gemini feature (default gemini-3.1-flash-lite)
//   GEMINI_FALLBACK_MODEL  tried automatically when the main model is busy
//                          (503 / overloaded / 429). Unset or same as main → no fallback.
export const GEMINI_MODEL = String(process.env.GEMINI_MODEL || '').trim() || 'gemini-3.1-flash-lite';
const GEMINI_FALLBACK_MODEL = (() => {
  const v = String(process.env.GEMINI_FALLBACK_MODEL || '').trim();
  return v && v !== GEMINI_MODEL ? v : null;
})();
console.log(`🤖 Gemini model: ${GEMINI_MODEL} | fallback: ${GEMINI_FALLBACK_MODEL || 'off'}`);

// The model to switch to after `err` from `modelName`, or null to keep the same one.
export function geminiFallbackFor(modelName, err) {
  if (!GEMINI_FALLBACK_MODEL || modelName === GEMINI_FALLBACK_MODEL) return null;
  return isGeminiBusyError(err) ? GEMINI_FALLBACK_MODEL : null;
}
export const GEMINI_POOL_MODEL = GEMINI_MODEL; // pool generation + match-topic (set via GEMINI_MODEL env)
// Optional thinking level for pool generation only (env GEMINI_POOL_THINKING:
// minimal | low | medium | high). Unset/invalid → no thinkingConfig is sent.
const GEMINI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'];
export const GEMINI_POOL_THINKING = (() => {
  const raw = String(process.env.GEMINI_POOL_THINKING || '').trim().toLowerCase();
  if (!raw) return null;
  if (GEMINI_THINKING_LEVELS.includes(raw)) return raw;
  console.warn(`⚠️ GEMINI_POOL_THINKING="${raw}" is not one of ${GEMINI_THINKING_LEVELS.join('|')} — ignoring it.`);
  return null;
})();
console.log(`🧠 Pool generation thinking level: ${GEMINI_POOL_THINKING || 'default (no thinkingConfig sent)'}`);
// Optional separate model for "hard" subjects during pool generation only.
//   GEMINI_POOL_MODEL_HARD     model id (passed through as-is). Unset/empty →
//                              hard subjects use GEMINI_POOL_MODEL like everything else.
//   GEMINI_POOL_HARD_SUBJECTS  comma list of taxonomy subject names (case-insensitive),
//                              default "Reasoning,Mathematics".
//   GEMINI_POOL_THINKING_HARD  minimal|low|medium|high for hard calls only.
//                              Unset/invalid → no thinkingConfig sent for hard calls.
export const GEMINI_POOL_MODEL_HARD = String(process.env.GEMINI_POOL_MODEL_HARD || '').trim() || null;
const GEMINI_POOL_HARD_SUBJECTS = new Set(
  String(process.env.GEMINI_POOL_HARD_SUBJECTS || 'Reasoning,Mathematics')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
);
export const GEMINI_POOL_THINKING_HARD = (() => {
  const raw = String(process.env.GEMINI_POOL_THINKING_HARD || '').trim().toLowerCase();
  if (!raw) return null;
  if (GEMINI_THINKING_LEVELS.includes(raw)) return raw;
  console.warn(`⚠️ GEMINI_POOL_THINKING_HARD="${raw}" is not one of ${GEMINI_THINKING_LEVELS.join('|')} — ignoring it.`);
  return null;
})();
if (GEMINI_POOL_MODEL_HARD) {
  console.log(`🧠 Pool generation hard-subject model: ${GEMINI_POOL_MODEL_HARD} for [${[...GEMINI_POOL_HARD_SUBJECTS].join(', ')}], thinking level: ${GEMINI_POOL_THINKING_HARD || 'default (no thinkingConfig sent)'}`);
} else {
  console.log(`🧠 Pool generation hard-subject model: off (GEMINI_POOL_MODEL_HARD unset — all subjects use ${GEMINI_POOL_MODEL})`);
}
// 'hard' only when a hard model is configured AND the subject is in the list.
export function poolGenerationTier(subject) {
  if (!GEMINI_POOL_MODEL_HARD) return 'normal';
  return GEMINI_POOL_HARD_SUBJECTS.has(String(subject || '').trim().toLowerCase()) ? 'hard' : 'normal';
}
// ----------------------------------------------------------------------
// Gemini helpers
// ----------------------------------------------------------------------

export function isGeminiBusyError(err) {
  const m = String(err?.message || '');
  return /\b(503|429)\b|Service Unavailable|overloaded|high demand|unavailable/i.test(m);
}

// ----------------------------------------------------------------------
// Gemini pacing. The free tier allows 15 requests per minute per project;
// going over it returns 429 and burns retries. Every engine call waits for
// a slot here so the whole server stays under the limit (default 12/min,
// leaving room for the other Gemini features). Set GEMINI_MAX_RPM in the
// environment to raise it after moving to the paid tier.
// ----------------------------------------------------------------------
const GEMINI_MAX_CALLS_PER_MINUTE = Math.max(1, Number(process.env.GEMINI_MAX_RPM) || 12);
const geminiCallTimes = [];
let geminiSlotQueue = Promise.resolve();
const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));

function waitForGeminiSlot() {
  const turn = geminiSlotQueue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (geminiCallTimes.length && now - geminiCallTimes[0] >= 60000) geminiCallTimes.shift();
      if (geminiCallTimes.length < GEMINI_MAX_CALLS_PER_MINUTE) {
        geminiCallTimes.push(now);
        return;
      }
      await sleepMs(60000 - (now - geminiCallTimes[0]) + 100);
    }
  });
  geminiSlotQueue = turn.catch(() => {});
  return turn;
}

// How long to wait before retrying a failed Gemini call, or null = don't retry.
//   429 per-minute quota -> Google's own "retry in Xs" (max 45s)
//   429 per-day quota    -> no retry (waiting won't help)
//   400 "User location is not supported" -> Google sometimes misreads our
//        server's location for a single request; a retry usually passes.
//   503 / overloaded     -> 3s
function geminiRetryDelayMs(err) {
  const m = String(err?.message || '');
  if (/\b429\b|Too Many Requests|quota/i.test(m)) {
    if (/per\s*day|PerDay/i.test(m)) return null;
    const hinted = m.match(/retry in ([\d.]+)s/i);
    return Math.min(45000, Math.ceil((hinted ? Number(hinted[1]) : 20) * 1000) + 1000);
  }
  if (/User location is not supported/i.test(m)) return 2500;
  if (isGeminiBusyError(err)) return 3000;
  return 1500;
}

// One line of token usage per Gemini reply (parsed or not). Counts only — never
// prompt or question text. Missing fields print 0; never throws.
function logGeminiUsage(label, modelName, thinkingLevel, result, parsed, parseFailed = false) {
  try {
    const u = result?.response?.usageMetadata || {};
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const tail = parseFailed
      ? ' parse=failed'
      : (Array.isArray(parsed?.questions) ? ` questions=${parsed.questions.length}` : '');
    console.log(`🧮 [${label}] model=${modelName} thinking=${thinkingLevel || 'default'} prompt=${n(u.promptTokenCount)} output=${n(u.candidatesTokenCount)} thoughts=${n(u.thoughtsTokenCount)} total=${n(u.totalTokenCount)}${tail}`);
  } catch { /* logging must never break generation */ }
}

// Parse a Gemini JSON reply. Tries the whole text first; if that fails, slices
// from whichever of '{' / '[' comes first to the last matching '}' / ']'
// (handles ```json fences and stray prose). A bare array — Gemini sometimes
// drops the {"questions": ...} wrapper — is returned as { questions: [...] }.
// Throws if nothing parses.
function parseGeminiJsonText(text) {
  const raw = String(text ?? '');
  let parsed;
  try {
    parsed = JSON.parse(sanitizeJsonEscapes(raw.trim()));
  } catch {
    const brace = raw.indexOf('{');
    const bracket = raw.indexOf('[');
    let start;
    if (brace === -1) start = bracket;
    else if (bracket === -1) start = brace;
    else start = Math.min(brace, bracket);
    if (start === -1) throw new Error("Invalid AI response structure.");
    const end = raw.lastIndexOf(raw[start] === '{' ? '}' : ']');
    if (end <= start) throw new Error("Invalid AI response structure.");
    parsed = JSON.parse(sanitizeJsonEscapes(raw.substring(start, end + 1)));
  }
  if (Array.isArray(parsed)) return { questions: parsed };
  return parsed;
}

// Structured-output schemas for pool generation (match buildPoolGenerationPrompt).
export const POOL_MCQ_RESPONSE_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    questions: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          key: { type: SchemaType.STRING },
          question: { type: SchemaType.STRING },
          options: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING }, minItems: 4, maxItems: 4 },
          correctOptionIndex: { type: SchemaType.INTEGER },
          explanation: { type: SchemaType.STRING }
        },
        required: ['key', 'question', 'options', 'correctOptionIndex', 'explanation']
      }
    }
  },
  required: ['questions']
};
export const POOL_SUBJECTIVE_RESPONSE_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    questions: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          key: { type: SchemaType.STRING },
          question: { type: SchemaType.STRING },
          explanation: { type: SchemaType.STRING }
        },
        required: ['key', 'question', 'explanation']
      }
    }
  },
  required: ['questions']
};

// One Gemini call that must return JSON. 3 tries, each failure logged.
export async function callGeminiJson(prompt, { temperature = 1.0, timeoutMs = 60000, label = 'gemini', thinkingLevel = null, responseSchema = null, model: modelName = GEMINI_POOL_MODEL } = {}) {
  const generationConfig = { responseMimeType: "application/json", temperature };
  // Structured output: only added when given (pool generation), so other calls are unchanged.
  if (responseSchema) generationConfig.responseSchema = responseSchema;
  // Only added when set, so calls without it send exactly the same request as before.
  // (The legacy SDK's types don't list thinkingConfig, but it JSON-serialises
  // generationConfig as-is, so the field reaches the API.)
  if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
  // Model is picked per attempt: when the current one is busy (503/429) and a
  // GEMINI_FALLBACK_MODEL is set, the remaining attempts use the fallback.
  let currentModelName = modelName;

  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let timer;
    try {
      const model = genAI.getGenerativeModel({ model: currentModelName, generationConfig });
      await waitForGeminiSlot();
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      });
      const result = await Promise.race([model.generateContent(prompt), timeout]);
      // Parse inside its own try so token usage is logged even when the reply
      // can't be parsed (those tokens are still billed); the error is then
      // rethrown to the retry logic below exactly as before.
      let parsed, parseErr = null;
      try {
        parsed = parseGeminiJsonText(result.response.text());
      } catch (e) {
        parseErr = e;
      }
      logGeminiUsage(label, currentModelName, thinkingLevel, result, parseErr ? null : parsed, !!parseErr);
      if (parseErr) throw parseErr;
      return parsed;
    } catch (err) {
      lastErr = err;
      console.warn(`⚠️ ${label}: attempt ${attempt}/3 failed (${currentModelName}) — ${String(err?.message || err).slice(0, 220)}`);
      const fallback = attempt < 3 ? geminiFallbackFor(currentModelName, err) : null;
      if (fallback) {
        // Switch model and retry quickly — waiting on the busy model won't help.
        console.warn(`🔁 ${label}: ${currentModelName} busy — switching to ${fallback}`);
        currentModelName = fallback;
        await sleepMs(500);
        continue;
      }
      const delay = geminiRetryDelayMs(err);
      if (delay === null) break;
      if (attempt < 3) await sleepMs(delay);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

export async function runWithConcurrency(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      try {
        results[i] = { ok: true, value: await tasks[i]() };
      } catch (err) {
        results[i] = { ok: false, error: err };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
