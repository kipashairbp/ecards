// ---------------------------------------------------------------------------
// Local rotating backups of the SQLite database — protects against
// accidental deletion, a bad write, or app-level data corruption. This does
// NOT protect against losing the whole persistent disk (a backup stored on
// the same disk as the thing it's backing up is gone if that disk is), which
// is a real, separate risk on this platform (see db.js's seed-password
// comment about a disk that fails to attach). Real off-disk protection needs
// somewhere else to send backups to (S3/Backblaze/etc, or emailing them out)
// — that needs credentials this app doesn't have configured, so it isn't
// attempted here. The manual "Download Backup Now" action (settings.js) is
// the practical off-disk option in the meantime: it hands the admin a file
// they can save wherever they want, on demand.
// ---------------------------------------------------------------------------
import { join } from 'path';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, statfsSync } from 'fs';
import { db, DATA_DIR } from '../db.js';

export const BACKUP_DIR = join(DATA_DIR, 'backups');
if (!existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true });

// Retention is a count, not a time window, deliberately — this disk is only
// 1GB total (shared with uploaded contracts/logos/attachments), so an
// unbounded time-based policy risks filling it if the DB ever grows. 12
// snapshots at the default 4-hour interval covers 48 hours of history.
const RETENTION_COUNT = +process.env.BACKUP_RETENTION_COUNT || 12;
const FILENAME_RE = /^ecards-(\d{8}-\d{6})\.sqlite$/;

function backupFilename(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `ecards-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.sqlite`;
}

// Uses SQLite's own online-backup API (db.backup()) rather than copying the
// file directly — a plain fs copy of a live WAL-mode database can capture a
// torn/inconsistent snapshot mid-write; .backup() is the safe way to do this
// while the app keeps serving requests.
// Backups share the disk with the live database, uploaded files and the
// SQLite WAL. 12 full copies used to be written with no regard for free space,
// and the new copy was written BEFORE the oldest was removed — so when the
// database grew (see apiCallLog.js) the disk filled, the database could no
// longer write, and the site went down. Now: all backups together may use at
// most 40% of the disk, the free space must cover the new copy with room to
// spare, the oldest copies are dropped first to make room (the newest one is
// always kept), and if there still is not room the backup is skipped loudly
// instead of half-written.
export function planBackupPrune(files, dbBytes, disk) {
  // files: newest first [{filename, sizeBytes}]; disk: { free, total } or null
  const keep = [...files];
  const drop = [];
  if (!disk) return { drop, ok: true };
  let free = disk.free;
  const used = () => keep.reduce((a, f) => a + f.sizeBytes, 0);
  const fits = () => free >= dbBytes * 1.5 && used() + dbBytes <= disk.total * 0.4;
  while (!fits() && keep.length > 1) { const f = keep.pop(); drop.push(f.filename); free += f.sizeBytes; }
  return { drop, ok: fits() };
}
function diskInfo() {
  try { const s = statfsSync(DATA_DIR); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; }
}
export async function runBackup() {
  let dbBytes = 0;
  try { dbBytes = statSync(join(DATA_DIR, 'ecards.sqlite')).size; } catch { /* unknown size: be conservative below */ }
  const plan = planBackupPrune(listBackups(), dbBytes, diskInfo());
  for (const name of plan.drop) { try { unlinkSync(join(BACKUP_DIR, name)); } catch { /* already gone */ } }
  if (plan.drop.length) console.warn(`[backup] removed ${plan.drop.length} old backup(s) to stay within the disk budget`);
  if (!plan.ok) throw new Error('Not enough free disk space for a backup (backups may use at most 40% of the disk). Free up or enlarge the disk.');
  const path = join(BACKUP_DIR, backupFilename());
  try { await db.backup(path); } catch (e) { try { unlinkSync(path); } catch { /* nothing half-written to remove */ } throw e; }
  pruneOldBackups();
  return path;
}

function pruneOldBackups() {
  const files = listBackups();
  for (const f of files.slice(RETENTION_COUNT)) {
    try { unlinkSync(join(BACKUP_DIR, f.filename)); } catch { /* already gone */ }
  }
}

export function listBackups() {
  if (!existsSync(BACKUP_DIR)) return [];
  return readdirSync(BACKUP_DIR)
    .filter((f) => FILENAME_RE.test(f))
    .map((filename) => {
      const stat = statSync(join(BACKUP_DIR, filename));
      return { filename, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Resolves a backup filename to a safe absolute path, or null — the regex
// match is also the path-traversal guard (no '..', no '/', exact shape only).
export function backupPath(filename) {
  if (!FILENAME_RE.test(filename)) return null;
  const path = join(BACKUP_DIR, filename);
  return existsSync(path) ? path : null;
}
