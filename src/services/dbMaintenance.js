// ---------------------------------------------------------------------------
// Start-up database maintenance. SQLite never gives disk back by itself: after
// a table that ran away (see apiCallLog.js) is cleaned, the database FILE stays
// as big as it ever was (and every backup copies that full size). So on start:
//   1. fold the write-ahead log back in and truncate it,
//   2. prune the outbound-call log,
//   3. if the file is mostly empty pages, VACUUM it down to its real size.
// VACUUM only needs room for the REAL data (not for the bloated file), so if
// the disk is too full for that, the automatic backups — copies of the same
// bloated database — are the one expendable thing; they are removed oldest
// first (the live database is never touched) and fresh, small ones follow once
// the file has shrunk. All of it happens before the server starts listening so
// nothing is writing while the file is rewritten. Never throws.
// ---------------------------------------------------------------------------
import { statSync, statfsSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { db, DATA_DIR } from '../db.js';
import { pruneApiCallLog } from './apiCallLog.js';
import { BACKUP_DIR, listBackups } from './backup.js';

const MB = 1024 * 1024;
const DB_FILE = join(DATA_DIR, 'ecards.sqlite');
const mb = (n) => `${(n / MB).toFixed(1)} MB`;

// Pure: is compacting worth doing, and is there disk for it? liveBytes is the real data.
export function compactionPlan({ fileBytes, freeListBytes, liveBytes, freeDiskBytes, minBytes }) {
  const worth = fileBytes >= minBytes && freeListBytes >= 50 * MB && freeListBytes >= fileBytes * 0.3;
  const neededFree = Math.ceil(liveBytes * 2.2) + 64 * MB; // temp copy + journal/WAL of the rewritten pages
  return { worth, neededFree, enoughDisk: freeDiskBytes == null || freeDiskBytes >= neededFree };
}
// Pure: which backups (newest first) to remove, oldest first, until `neededFree` fits.
export function backupsToFree(files, freeDiskBytes, neededFree) {
  const drop = []; let free = freeDiskBytes;
  for (const f of [...files].reverse()) { if (free >= neededFree) break; drop.push(f.filename); free += f.sizeBytes; }
  return { drop, free };
}
const freeDisk = () => { try { const s = statfsSync(DATA_DIR); return s.bavail * s.bsize; } catch { return null; } };
const sizes = () => ({ db: existsSync(DB_FILE) ? statSync(DB_FILE).size : 0, wal: existsSync(DB_FILE + '-wal') ? statSync(DB_FILE + '-wal').size : 0 });

export async function startupMaintenance({ minBytes = (+process.env.DB_COMPACT_MIN_MB || 200) * MB, freeDiskOverride } = {}) {
  const result = { compacted: false };
  try {
    const before = sizes();
    console.log(`[db] maintenance: database ${mb(before.db)}, WAL ${mb(before.wal)}, free disk ${freeDiskOverride != null ? mb(freeDiskOverride) : (freeDisk() == null ? 'unknown' : mb(freeDisk()))}`);
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.warn('[db] WAL checkpoint skipped:', e.message); }
    await pruneApiCallLog();
    const pageSize = db.pragma('page_size', { simple: true });
    const pages = db.pragma('page_count', { simple: true });
    const freePages = db.pragma('freelist_count', { simple: true });
    const fileBytes = pages * pageSize, freeListBytes = freePages * pageSize, liveBytes = fileBytes - freeListBytes;
    const plan = compactionPlan({ fileBytes, freeListBytes, liveBytes, freeDiskBytes: freeDiskOverride ?? freeDisk(), minBytes });
    if (!plan.worth) { console.log(`[db] maintenance: no compaction needed (${mb(freeListBytes)} reclaimable of ${mb(fileBytes)})`); return result; }
    let free = freeDiskOverride ?? freeDisk();
    if (!plan.enoughDisk) {
      const freed = backupsToFree(listBackups(), free, plan.neededFree);
      for (const name of freed.drop) { try { unlinkSync(join(BACKUP_DIR, name)); } catch { /* gone */ } }
      if (freed.drop.length) console.warn(`[db] disk too full to compact: removed ${freed.drop.length} oversized automatic backup(s) (oldest first); new ones are made once the database is small again`);
      free = freeDiskOverride != null ? freed.free : freeDisk(); // simulated disk (tests) adds up what was removed; a real one is re-read
    }
    if (free != null && free < plan.neededFree) { console.error(`[db] cannot compact: needs about ${mb(plan.neededFree)} free, only ${mb(free)} available. Enlarge the disk or delete files in ${DATA_DIR}.`); return result; }
    console.log(`[db] compacting: ${mb(freeListBytes)} of ${mb(fileBytes)} is unused space; rewriting the database (this can take a minute — the server starts right after)…`);
    const t0 = Date.now();
    db.exec('VACUUM');
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    const after = sizes();
    console.log(`[db] compacted in ${Math.round((Date.now() - t0) / 1000)}s: ${mb(before.db)} -> ${mb(after.db)}`);
    return { compacted: true, beforeBytes: before.db, afterBytes: after.db };
  } catch (e) {
    console.error('[db] startup maintenance failed (the server will start anyway):', e.message);
    return result;
  }
}
