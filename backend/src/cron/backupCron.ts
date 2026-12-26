import { getBackupSettings, runBackup, pruneBackups } from '../modules/backup/backup.service';

/**
 * Scheduler for in-process database backups.
 * Runs only in the API process (skipped when DISABLE_API=true, i.e. the worker
 * container) so the backup doesn't fire twice in a multi-container deployment.
 */
export function isBackupProcess(): boolean {
  return process.env.DISABLE_API !== 'true';
}

let running = false;

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const settings = await getBackupSettings();
    if (!settings.enabled || settings.schedule.type === 'off') {
      scheduleNext();
      return;
    }
    const now = new Date();
    const lastIso = await getLastRun();
    if (lastIso) {
      const last = new Date(lastIso);
      // Already ran in the current scheduled window (same day, after the scheduled time)?
      const scheduledToday = new Date(now);
      scheduledToday.setHours(settings.schedule.hour, settings.schedule.minute, 0, 0);
      if (last >= scheduledToday && last <= now) {
        scheduleNext();
        return;
      }
    }
    if (now.getHours() === settings.schedule.hour && now.getMinutes() === settings.schedule.minute) {
      console.log('[Backup] Scheduled backup starting...');
      try {
        const res = await runBackup();
        console.log(`[Backup] Completed: ${res.file} (${formatMb(res.sizeBytes)} in ${(res.durationMs / 1000).toFixed(1)}s)`);
      } catch (err) {
        console.error('[Backup] Scheduled backup failed:', err);
      }
      scheduleNext();
      return;
    }
    scheduleNext();
  } catch (err) {
    console.error('[Backup] Scheduler tick error:', err);
    scheduleNext();
  } finally {
    running = false;
  }
}

async function getLastRun(): Promise<string | null> {
  try {
    const { query } = await import('../config/db');
    const { rows } = await query(`SELECT value FROM admin_settings WHERE key = 'backup_last_run_at'`);
    if (rows.length > 0) return String(rows[0].value);
  } catch {}
  return null;
}

function scheduleNext(): void {
  setTimeout(tick, TICK_MS).unref();
}

// Check once a minute; a missed exact-minute match (e.g. process restart) is
// recovered on the next tick by the last-run window check.
const TICK_MS = 60 * 1000;

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

if (isBackupProcess()) {
  console.log('[Backup] In-process backup scheduler started (API process)');
  setTimeout(tick, 15_000).unref();
  // Prune on startup too, in case retention settings changed while down
  setTimeout(() => { pruneBackups().catch(() => {}); }, 30_000).unref();
}
