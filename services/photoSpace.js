import { supabase } from '../lib/supabase.js';

// 🧹 ROOM FOR ANSWER PHOTOS
// Each student has 100 MB in the private bucket (the free plan has 1 GB for
// everybody). Above that the oldest files are deleted by themselves; the marks
// and the analysis of those tests stay. The app says so before a test with
// photos is submitted. Runs every 10 minutes and after such a submit.
const BUCKET = 'subjective-uploads';
const MAX_BYTES_PER_STUDENT = 100 * 1024 * 1024;
const TRIM_MS = 10 * 60 * 1000;
const REMOVE_BATCH = 100;

let trimming = false;

export async function trimPhotos() {
  if (trimming) return;
  trimming = true;
  try {
    const { data, error } = await supabase.rpc('photos_over_limit', { p_limit: MAX_BYTES_PER_STUDENT });
    if (error) throw error;
    const paths = data.map(row => row.path);
    for (let i = 0; i < paths.length; i += REMOVE_BATCH) {
      const { error: removeError } = await supabase.storage.from(BUCKET).remove(paths.slice(i, i + REMOVE_BATCH));
      if (removeError) throw removeError;
    }
    if (paths.length) console.log(`🧹 ${paths.length} old answer photo(s) deleted to make room`);
  } catch (error) {
    console.error("❌ Old answer photos could not be deleted:", error?.message || error);
  } finally {
    trimming = false;
  }
}

export function watchPhotos() {
  trimPhotos();
  setInterval(trimPhotos, TRIM_MS);
}
