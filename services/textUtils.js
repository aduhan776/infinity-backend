// ======================================================================
// 🧠 HELPER: Simple word-overlap similarity check (Similarity Safety Net)
// Not semantic — a lightweight Jaccard-style overlap on normalized words.
// Used to catch a freshly generated question that's just a reworded
// duplicate of something already in the pool for the same tag combo.
// ======================================================================
// ======================================================================
// 🧠 HELPER: Normalize tag fields (exam, subject, topic) so the pool
// treats "SSC CGL", "ssc cgl", and "SSC   CGL" as the exact same tag.
// Postgres text equality is case-sensitive by default, so without this,
// casing drift alone would silently fragment the pool and quietly bring
// back the repetition/duplication problem this whole system exists to fix.
// Only affects internal matching tags — never touches question text itself.
// ======================================================================
export function normalizeTag(value) {
  if (!value || typeof value !== 'string') return value;
  return value.trim().replace(/\s+/g, ' ').toUpperCase();
}

function normalizeToWords(text) {
  return (text || "")
    .toLowerCase()
    // \p{L}\p{M}\p{N}: keep letters, matras and digits of any script, so
    // Hindi (Devanagari) questions are compared properly too.
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean);
}

function wordOverlapRatio(wordsA, wordsB) {
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  let overlap = 0;
  for (const w of setA) if (setB.has(w)) overlap++;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : overlap / union;
}

const SIMILARITY_THRESHOLD = 0.85; // tune this later if it's too strict/loose in practice

// ======================================================================
// 🧮 SAFETY-NET LATEX NORMALIZER
// The prompt instructs Gemini to wrap all math in $...$, but LLM prompt
// compliance is never 100% — this is a code-side backstop that catches the
// most common raw-math patterns it still occasionally leaks (bare "x^2",
// "√(...)", lone Greek letters) and auto-wraps them, so a missed instruction
// doesn't reach the student as unrendered "tan^2θ" plain text. This does NOT
// replace the prompt fix — it's a second line of defense for whatever slips
// through, since we can never fully guarantee generation-time compliance.
// ======================================================================
function autoWrapStrayLatex(text) {
  if (!text || typeof text !== 'string') return text;

  // Skip segments already inside $...$ so we never double-wrap.
  const segments = text.split(/(\$[^$]+\$)/g);

  return segments.map(seg => {
    if (seg.startsWith('$') && seg.endsWith('$')) return seg; // already LaTeX

    let fixed = seg;

    // Build a raw (un-dollar-wrapped) LaTeX form of a chunk of math text —
    // converts exponents and Greek letters to LaTeX commands WITHOUT adding
    // $ signs, so it's safe to nest inside \sqrt{...} or other wrappers
    // without producing invalid nested-$ LaTeX.
    const toRawLatex = (s) => {
      let r = s;
      r = r.replace(/([a-zA-Z0-9αβγθλμπφω]+)\^(\{[^}]+\}|[a-zA-Z0-9]+)/g, (_, base, exp) => {
        const cleanExp = exp.startsWith('{') ? exp : `{${exp}}`;
        return `${base}^${cleanExp}`;
      });
      r = r.replace(/([θλμπφωΔαβγ])/g, (match) => `\\${greekName(match)}`);
      return r;
    };

    // √(...) or √x  ->  $\sqrt{...}$ — process inner content for nested
    // exponents/Greek letters first, then wrap the WHOLE sqrt expression
    // in a single pair of $ (never nest $ inside $).
    fixed = fixed.replace(/√\(([^)]+)\)/g, (_, inner) => `$\\sqrt{${toRawLatex(inner)}}$`);
    fixed = fixed.replace(/√([a-zA-Z0-9]+)/g, (_, inner) => `$\\sqrt{${toRawLatex(inner)}}$`);

    // Re-split on the sqrt replacements we just made so we don't touch
    // their contents again in the passes below.
    const subSegments = fixed.split(/(\$[^$]+\$)/g);
    fixed = subSegments.map(sub => {
      if (sub.startsWith('$') && sub.endsWith('$')) return sub; // just-wrapped sqrt, leave alone

      // base^exponent (letters/digits, optional grouped exponent) -> $base^{exponent}$
      let s = sub.replace(/([a-zA-Z0-9αβγθλμπφω]+)\^(\{[^}]+\}|[a-zA-Z0-9]+)/g, (_, base, exp) => {
        const cleanExp = exp.startsWith('{') ? exp : `{${exp}}`;
        return `$${base}^${cleanExp}$`;
      });

      // Bare Greek letters used as math variables (θ, λ, π, etc.) standing alone
      s = s.replace(/([θλμπφωΔαβγ])/g, (match) => `$\\${greekName(match)}$`);

      return s;
    }).join('');

    return fixed;
  }).join('');
}

function greekName(ch) {
  const map = { 'θ': 'theta', 'λ': 'lambda', 'μ': 'mu', 'π': 'pi', 'φ': 'phi', 'ω': 'omega', 'Δ': 'Delta', 'α': 'alpha', 'β': 'beta', 'γ': 'gamma' };
  return map[ch] || ch;
}

// ======================================================================
// 🛡️ SAFETY NET: Sanitize broken backslash escapes in raw Gemini output
// BEFORE JSON.parse() runs.
//
// Why this exists: Gemini is instructed to output LaTeX (e.g. \frac{1}{2},
// \sqrt{x}, \theta) inside JSON string values. Valid JSON requires those
// backslashes to be DOUBLED (\\frac) so that after parsing, a single
// backslash survives. When Gemini forgets to double them, two failure
// modes happen:
//   1) The single backslash + next letter accidentally forms a JSON-
//      RESERVED escape (\f = form-feed, \t = tab, \n = newline, etc).
//      JSON.parse() silently "succeeds" but SWALLOWS the backslash and
//      that one letter, corrupting output — e.g. "\frac{1}{2}" parses
//      into "rac{1}{2}" because \f is consumed as a lone form-feed char.
//   2) The single backslash + next char is NOT a valid JSON escape at
//      all (e.g. a stray \' from an apostrophe). JSON.parse() throws
//      "Bad escaped character in JSON at position X" and the whole
//      generation call crashes (this is the AI Labs error case).
//
// NOTE: We deliberately do NOT try to blanket-detect "any backslash not
// already a valid JSON escape" — that's ambiguous, because \f, \t, \n etc.
// are simultaneously valid standalone JSON escapes AND the first letter of
// legitimate LaTeX commands (\frac, \tan, \newcommand...). There's no way
// to tell those apart generically. Instead we target the two KNOWN, real
// failure sources directly:
//   (a) A known finite list of LaTeX command names Gemini is instructed
//       to use — double the backslash only when one of these follows it.
//   (b) A stray \' (backslash-apostrophe), which is never valid JSON and
//       always represents an over-escaped apostrophe — the backslash is
//       simply dropped, restoring the plain apostrophe.
// ======================================================================
export function sanitizeJsonEscapes(rawText) {
  if (typeof rawText !== 'string') return rawText;

  const knownLatexCommands = [
    'dfrac', 'frac', 'sqrt', 'theta', 'lambda', 'omega', 'Omega', 'Delta',
    'delta', 'alpha', 'beta', 'gamma', 'Gamma', 'tan', 'sin', 'cos', 'cot',
    'sec', 'csc', 'ln', 'log', 'times', 'div', 'cdot', 'circ', 'infty',
    'leq', 'geq', 'neq', 'approx', 'rightarrow', 'leftarrow', 'Rightarrow',
    'sum', 'int', 'partial', 'nabla', 'vec', 'hat', 'bar', 'overline',
    'underline', 'text', 'left', 'right', 'mu', 'pi', 'phi'
  ].sort((a, b) => b.length - a.length); // longest-first so "dfrac" wins over "frac"
  const cmdPattern = knownLatexCommands.join('|');

  let out = rawText;

  // 1) Double any single backslash immediately followed by a known LaTeX
  //    command name (skip ones already doubled, via negative lookbehind).
  const latexRegex = new RegExp(`(?<!\\\\)\\\\(${cmdPattern})`, 'g');
  out = out.replace(latexRegex, '\\\\$1');

  // 2) A stray \' is never valid JSON — it almost always means Gemini
  //    over-escaped a plain apostrophe (e.g. in "Earth's"). Drop the
  //    backslash entirely rather than doubling it, restoring the intended
  //    plain apostrophe character.
  out = out.replace(/(?<!\\)\\'/g, "'");

  return out;
}

// An option that is a picture instead of text: "img:<path>" as stored, or the
// picture itself as the Pool Import page sends it (services/questionImages.js).
export const isFigure = (value) => typeof value === 'string' && /^(img:|<svg\b|data:image\/)/.test(value);

// Which pictures a question has, as one text; '' = none. Same words with
// another picture is another question ("Find the mirror image of the figure").
export function figureKey(image, options) {
  const figures = (Array.isArray(options) ? options : []).filter(isFigure).sort();
  return image || figures.length ? JSON.stringify([image || null, ...figures]) : '';
}

export function applyLatexSafetyNet(question) {
  if (!question) return question;
  const patched = { ...question };
  if (typeof patched.question === 'string') {
    patched.question = autoWrapStrayLatex(patched.question);
  }
  if (Array.isArray(patched.options)) {
    patched.options = patched.options.map(opt => typeof opt === 'string' && !isFigure(opt) ? autoWrapStrayLatex(opt) : opt);
  }
  if (typeof patched.explanation === 'string') {
    patched.explanation = autoWrapStrayLatex(patched.explanation);
  }
  return patched;
}

export function isLikelyDuplicate(newQuestion, existingEntries) {
  const newCombinedText = `${newQuestion.question || ""} ${(newQuestion.options || []).join(" ")}`;
  const newWords = normalizeToWords(newCombinedText);

  for (const existing of existingEntries) {
    const existingCombinedText = `${existing.question_text || ""} ${Array.isArray(existing.options) ? existing.options.join(" ") : ""}`;
    const existingWords = normalizeToWords(existingCombinedText);
    if (wordOverlapRatio(newWords, existingWords) >= SIMILARITY_THRESHOLD) return true;
  }
  return false;
}

// ----------------------------------------------------------------------
// Same rule as isLikelyDuplicate, split up for the Pool Import page, which
// needs to know WHICH question matched and how closely (the admin then
// decides by hand). Word sets are built once per question and reused.
export function questionWordSet(question, options) {
  return new Set(normalizeToWords(`${question || ""} ${(Array.isArray(options) ? options : []).filter(o => !isFigure(o)).join(" ")}`));
}

export function wordSetSimilarity(setA, setB) {
  // Sizes this far apart can never reach the threshold: skip the counting.
  if (Math.min(setA.size, setB.size) < SIMILARITY_THRESHOLD * Math.max(setA.size, setB.size)) return 0;
  return wordOverlapRatio(setA, setB);
}

export const isSimilarEnough = (ratio) => ratio >= SIMILARITY_THRESHOLD;

// One UUID check for every route (was two copies: UUID_RE and UUID_RE).
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
