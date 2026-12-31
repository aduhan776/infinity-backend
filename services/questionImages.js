import { createHash } from 'node:crypto';
import { supabase } from '../lib/supabase.js';
import { runWithConcurrency } from '../lib/gemini.js';
import { isFigure } from './textUtils.js';

// ======================================================================
// 🖼️ QUESTION IMAGES (31 Dec 2026)
// The file is in the public bucket "question-images", the question only holds
// its path "<chapter id>/<name>.svg":
//   question_pool.question_image   the path, or null
//   question_pool.options          "img:<path>" where an option is a picture
// The name is made from the file's content: the same picture is stored once,
// the duplicate check can compare pictures by path, and the name tells nothing
// about the answer.
//
// The Pool Import page sends a picture inside the question itself:
//   "<svg …>…</svg>"  or  "data:image/png;base64,…" (png, jpeg, webp)
// or as "img:<path>" when it is in the bucket already (editing a question).
// ======================================================================
const BUCKET = 'question-images';
const MAX_SVG_CHARS = 200 * 1024;
const MAX_PHOTO_BYTES = 1024 * 1024; // same as the bucket's own limit
const PHOTO_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const PHOTO_TYPES = {
  png: { ext: 'png', is: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpeg: { ext: 'jpg', is: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  webp: { ext: 'webp', is: (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' }
};

// A drawing may only draw. Only these elements are allowed, so nothing in it can
// run, and nothing can be loaded from elsewhere.
const SVG_ELEMENTS = new Set(['svg', 'g', 'defs', 'title', 'desc', 'path', 'line', 'polyline', 'polygon', 'rect', 'circle', 'ellipse',
  'text', 'tspan', 'use', 'marker', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'stop']);
const SVG_TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const SVG_TEXT = /[^<&]*(?:&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);[^<&]*)*/y;
const BAD_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;

// → null when fine, else the error code. Also makes sure every tag is closed:
// a browser shows nothing at all for a drawing with one tag open.
function checkSvg(svg) {
  const open = [];
  let at = 0;
  while (at < svg.length) {
    SVG_TEXT.lastIndex = at;
    SVG_TEXT.exec(svg);
    if (SVG_TEXT.lastIndex > at) {
      if (!open.length) return 'image_broken';
      at = SVG_TEXT.lastIndex;
      if (at === svg.length) break;
    }
    if (/^<[!?]/.test(svg.slice(at, at + 2))) return 'image_unsafe';
    SVG_TAG.lastIndex = at;
    const tag = SVG_TAG.exec(svg);
    if (!tag) return 'image_broken';
    const [, closing, name, attributes, selfClosing] = tag;
    if (!SVG_ELEMENTS.has(name)) return 'image_unsafe';
    if (closing) {
      if (open.pop() !== name) return 'image_broken';
    } else {
      if (!open.length && at > 0) return 'image_broken'; // a second drawing after the first
      const names = new Set();
      for (const [, key, dq, sq] of attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const value = dq ?? sq;
        if (names.has(key) || BAD_ENTITY.test(value)) return 'image_broken';
        names.add(key);
        const prefix = key.includes(':') ? key.split(':')[0] : null;
        if (prefix && !['xml', 'xmlns'].includes(prefix) && !svg.includes(`xmlns:${prefix}=`)) return 'image_broken';
        if (key === 'xmlns' && value !== 'http://www.w3.org/2000/svg') return 'image_broken';
        if (/^on/i.test(key) || (/(^|:)href$/i.test(key) && !value.startsWith('#'))) return 'image_unsafe';
        // Inside url( ) only a part of this same drawing; "\" could hide a url.
        if (value.includes('\\') || /url\(\s*(?!["']?#)/i.test(value.replace(/&(quot|apos|#39);/g, '"'))) return 'image_unsafe';
      }
      if (name === 'svg' && at === 0 && !names.has('viewBox')) return 'image_broken';
      if (!selfClosing) open.push(name);
    }
    at = SVG_TAG.lastIndex;
  }
  return open.length ? 'image_broken' : null;
}

// → { path, file? } (file: still to be uploaded) | { error }
function readFigure(value, chapterId, known) {
  if (value.startsWith('img:')) {
    const path = value.slice(4);
    return known.has(path) ? { path } : { error: 'image_broken' };
  }
  let bytes, ext, contentType;
  if (value.startsWith('<svg')) {
    if (value.length > MAX_SVG_CHARS) return { error: 'image_too_big' };
    const error = checkSvg(value);
    if (error) return { error };
    // Without this the file is no picture for the browser when it stands alone.
    const svg = /^<svg\b[^>]*\sxmlns\s*=/.test(value) ? value : value.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
    bytes = Buffer.from(svg);
    ext = 'svg';
    contentType = 'image/svg+xml';
  } else {
    const photo = value.match(PHOTO_RE);
    if (!photo) return { error: 'image_broken' };
    bytes = Buffer.from(photo[2], 'base64');
    if (bytes.length > MAX_PHOTO_BYTES) return { error: 'image_too_big' };
    const type = PHOTO_TYPES[photo[1]];
    if (!type.is(bytes)) return { error: 'image_broken' };
    ext = type.ext;
    contentType = `image/${photo[1]}`;
  }
  const path = `${chapterId}/${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.${ext}`;
  return { path, file: { path, bytes, contentType } };
}

// Turns the pictures of one incoming question into paths.
// stored: { image, options } as saved now, when a saved question is edited; only
// its own pictures may come back as a path.
// → { image: path|null, options, files: [to upload], errors: [codes] }
export function resolveFigures({ image, options }, chapterId, stored = {}) {
  const known = new Set([stored.image, ...(stored.options || []).filter(isFigure).map(o => o.slice(4))].filter(Boolean));
  const files = [];
  const errors = new Set();
  const pathOf = (value) => {
    const r = readFigure(value, chapterId, known);
    if (r.error) { errors.add(r.error); return null; }
    if (r.file) files.push(r.file);
    return r.path;
  };
  // The question's own picture may also come as a plain path, as it is stored.
  const own = image && known.has(image) ? image : image ? pathOf(image) : null;
  return {
    image: own,
    options: options.map(o => {
      if (!isFigure(o)) return o;
      const path = pathOf(o);
      return path ? `img:${path}` : o;
    }),
    files,
    errors: [...errors]
  };
}

// Uploads before the questions are saved, so a saved question always has its
// pictures. Uploading the same file again changes nothing.
export async function uploadFigures(files) {
  const unique = [...new Map(files.map(f => [f.path, f])).values()];
  const results = await runWithConcurrency(unique.map(f => async () => {
    const { error } = await supabase.storage.from(BUCKET)
      .upload(f.path, f.bytes, { contentType: f.contentType, upsert: true, cacheControl: '31536000' });
    if (error) throw error;
  }), 8);
  const failed = results.find(r => !r.ok);
  if (failed) throw failed.error;
  return unique.length;
}
