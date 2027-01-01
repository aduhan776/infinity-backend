import { supabase } from '../lib/supabase.js';

// ======================================================================
// 🗑️ DELETE ACCOUNT (1 Jan 2027)
// Order of work:
//   1. Refused for admins and while a payment is running.
//   2. Photos first (they are not in the database). If that fails the account
//      is still whole and the student can try again.
//   3. The user. The database removes the rows of every table with it, in one
//      transaction. Only `payments` stay, without the link to the account.
// ======================================================================

const BUCKET = 'subjective-uploads';
const LIST_PAGE = 1000;
const REMOVE_BATCH = 100;
const PAYMENT_WAIT_MS = 15 * 60 * 1000; // an order this young may still be paid

// → null, or { status, error } to show to the student
export async function whyNotDelete(userId) {
  const { data: profile, error } = await supabase.from('profiles').select('is_admin').eq('id', userId).maybeSingle();
  if (error) throw error;
  if (profile?.is_admin === true) return { status: 403, error: 'Admin accounts cannot be deleted here.' };

  const { data: open, error: payError } = await supabase.from('payments').select('created_at')
    .eq('user_id', userId).eq('status', 'created')
    .gt('created_at', new Date(Date.now() - PAYMENT_WAIT_MS).toISOString())
    .order('created_at', { ascending: false }).limit(1);
  if (payError) throw payError;
  if (!open.length) return null;
  const minutes = Math.max(1, Math.ceil((new Date(open[0].created_at).getTime() + PAYMENT_WAIT_MS - Date.now()) / 60000));
  return { status: 409, error: `You started a payment a short while ago and it is not finished. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` };
}

export async function deleteAccount(userId) {
  await deletePhotos(userId);
  const { error } = await supabase.auth.admin.deleteUser(userId);
  if (error && error.code !== 'user_not_found') throw error; // not found: already deleted (pressed twice)
  // A photo that was still being uploaded from a phone. The account is gone
  // either way, so a failure here is only logged.
  await deletePhotos(userId).catch(e => console.error(`❌ Photos left after deleting ${userId}:`, e?.message || e));
}

async function deletePhotos(userId) {
  const paths = await listFiles(userId);
  for (let i = 0; i < paths.length; i += REMOVE_BATCH) {
    const { error } = await supabase.storage.from(BUCKET).remove(paths.slice(i, i + REMOVE_BATCH));
    if (error) throw error;
  }
}

// Every file below a folder. Storage lists one level at a time; a folder is an
// entry without an id.
async function listFiles(folder) {
  const files = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const { data, error } = await supabase.storage.from(BUCKET).list(folder, { limit: LIST_PAGE, offset });
    if (error) throw error;
    for (const entry of data) {
      const path = `${folder}/${entry.name}`;
      if (entry.id) files.push(path);
      else files.push(...await listFiles(path));
    }
    if (data.length < LIST_PAGE) return files;
  }
}
