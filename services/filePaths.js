// 🔐 FILES IN THE PRIVATE BUCKET "subjective-uploads"
// Every student has a folder named after the own user id. The storage address
// is built from the path, and an address turns "a/../b" (also written "%2e%2e"
// or with a backslash) into "b". So it is not enough that a path begins with
// the own folder: every part of it must be a plain name.
const PLAIN_NAME_RE = /^[A-Za-z0-9_.:-]{1,300}$/;
const MAX_PATH_LENGTH = 700;

export const isPlainName = (name) => typeof name === 'string' && PLAIN_NAME_RE.test(name) && !/^\.+$/.test(name);

export function isOwnFile(path, userId) {
  if (typeof path !== 'string' || path.length > MAX_PATH_LENGTH) return false;
  const parts = path.split('/');
  return parts.length > 1 && parts[0] === userId && parts.every(isPlainName);
}
