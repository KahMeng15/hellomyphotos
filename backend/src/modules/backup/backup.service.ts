import { spawn } from 'child_process';
import zlib from 'zlib';
import fs from 'fs';
import path from 'path';
import { query } from '../../config/db';

const BACKUP_ROOT = process.env.BACKUP_ROOT || path.resolve(process.cwd(), 'backups');

const TIERS = ['daily', 'weekly', 'monthly'] as const;
export type BackupTier = (typeof TIERS)[number];

export interface BackupSettings {
  enabled: boolean;
  schedule: { type: 'off' | 'daily'; hour: number; minute: number };
  keepDays: number;
  keepWeeks: number;
  keepMonths: number;
}

const DEFAULT_SETTINGS: BackupSettings = {
  enabled: true,
  schedule: { type: 'daily', hour: 3, minute: 0 },
  keepDays: 30,
  keepWeeks: 8,
  keepMonths: 6
};

export async function getBackupSettings(): Promise<BackupSettings> {
  const settings: BackupSettings = { ...DEFAULT_SETTINGS, schedule: { ...DEFAULT_SETTINGS.schedule } };
  try {
    const { rows } = await query(`SELECT key, value FROM admin_settings WHERE key LIKE 'backup_%'`);
    for (const r of rows) {
      const val = typeof r.value === 'string' && (r.key === 'backup_schedule') ? safeParse(r.value) : r.value;
      if (r.key === 'backup_enabled') settings.enabled = val === true || val === 'true';
      if (r.key === 'backup_schedule' && val && typeof val === 'object') {
        settings.schedule = {
          type: val.type === 'off' ? 'off' : 'daily',
          hour: clamp(Number(val.hour ?? 3), 0, 23),
          minute: clamp(Number(val.minute ?? 0), 0, 59)
        };
      }
      if (r.key === 'backup_keep_days') settings.keepDays = Math.max(0, parseInt(String(val), 10) || 0);
      if (r.key === 'backup_keep_weeks') settings.keepWeeks = Math.max(0, parseInt(String(val), 10) || 0);
      if (r.key === 'backup_keep_months') settings.keepMonths = Math.max(0, parseInt(String(val), 10) || 0);
    }
  } catch (err) {
    console.error('[Backup] Failed to read backup settings from DB, using defaults:', err);
  }
  return settings;
}

function safeParse(v: string): any {
  try { return JSON.parse(v); } catch { return null; }
}

function clamp(n: number, min: number, max: number): number {
  if (isNaN(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export async function setLastBackupAt(): Promise<void> {
  // value is a jsonb column, so the timestamp must be encoded as a JSON string
  const iso = JSON.stringify(new Date().toISOString());
  await query(
    `INSERT INTO admin_settings (key, value) VALUES ('backup_last_run_at', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [iso]
  );
}

export async function getLastBackupAt(): Promise<string | null> {
  try {
    const { rows } = await query(`SELECT value FROM admin_settings WHERE key = 'backup_last_run_at'`);
    if (rows.length > 0) return String(rows[0].value);
  } catch {}
  return null;
}

interface DbConfig { host: string; port: string; user: string; password: string; db: string; }

function getDbConfig(): DbConfig {
  return {
    host: process.env.DB_HOST || 'postgres',
    port: process.env.DB_PORT || '5432',
    user: process.env.DB_USER || 'hellomyphotos',
    password: process.env.DB_PASS || 'hellomyphotos_secret',
    db: process.env.DB_NAME || 'hellomyphotos'
  };
}

function tierDir(tier: BackupTier): string {
  return path.join(BACKUP_ROOT, tier);
}

function ensureDirs(): void {
  for (const t of TIERS) fs.mkdirSync(tierDir(t), { recursive: true });
}

function backupFileName(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `hellomyphotos_${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.sql.gz`;
}

/** Run pg_dump, gzip the output and write it to the daily tier directory. */
export async function runBackup(): Promise<{ file: string; sizeBytes: number; durationMs: number }> {
  const settings = await getBackupSettings();
  if (!settings.enabled) {
    throw new Error('Backups are disabled in settings');
  }

  ensureDirs();
  const cfg = getDbConfig();
  const fileName = backupFileName();
  const outPath = path.join(tierDir('daily'), fileName);
  const started = Date.now();

  await new Promise<void>((resolve, reject) => {
    const pgDump = spawn('pg_dump', [
      '-h', cfg.host,
      '-p', cfg.port,
      '-U', cfg.user,
      '-d', cfg.db,
      '--clean',
      '--if-exists',
      '--no-owner',
      '--no-privileges'
    ], {
      env: { ...process.env, PGPASSWORD: cfg.password },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const gzip = zlib.createGzip({ level: 6 });
    const out = fs.createWriteStream(outPath);

    let stderr = '';
    pgDump.stderr.on('data', (d) => { stderr += d.toString(); });

    pgDump.stdout.pipe(gzip).pipe(out);

    pgDump.on('error', reject);
    gzip.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => {
      if (pgDump.exitCode === 0) resolve();
      else reject(new Error(`pg_dump exited with code ${pgDump.exitCode}: ${stderr.slice(-2000)}`));
    });
    pgDump.on('close', (code) => {
      if (code !== 0) {
        out.destroy();
        fs.promises.unlink(outPath).catch(() => {});
        reject(new Error(`pg_dump exited with code ${code}: ${stderr.slice(-2000)}`));
      }
    });
  });

  const sizeBytes = (await fs.promises.stat(outPath)).size;
  await promoteToWeeklyMonthly(outPath);
  await pruneBackups(settings);
  await setLastBackupAt();

  logAuditSafe(`Database backup completed: ${fileName} (${formatBytes(sizeBytes)})`);
  return { file: fileName, sizeBytes, durationMs: Date.now() - started };
}

function logAuditSafe(message: string): void {
  console.log(`[Backup] ${message}`);
}

/** GFS promotion: copy the fresh dump to weekly/ (Sundays) and monthly/ (1st of month). */
async function promoteToWeeklyMonthly(dailyPath: string): Promise<void> {
  const now = new Date();
  const targets: string[] = [];
  if (now.getDay() === 0) targets.push(path.join(tierDir('weekly'), path.basename(dailyPath)));
  if (now.getDate() === 1) targets.push(path.join(tierDir('monthly'), path.basename(dailyPath)));
  for (const t of targets) {
    await fs.promises.copyFile(dailyPath, t);
  }
}

/** GFS retention pruning: remove files older than the configured per-tier cutoffs. */
export async function pruneBackups(settings?: BackupSettings): Promise<{ removed: number }> {
  const s = settings ?? await getBackupSettings();
  ensureDirs();
  const now = Date.now();
  const cutoffs: Record<BackupTier, number> = {
    daily: s.keepDays * 24 * 60 * 60 * 1000,
    weekly: s.keepWeeks * 7 * 24 * 60 * 60 * 1000,
    monthly: s.keepMonths * 30 * 24 * 60 * 60 * 1000
  };

  let removed = 0;
  for (const tier of TIERS) {
    const cutoff = cutoffs[tier];
    if (cutoff <= 0) continue; // 0 = keep everything in this tier
    const files = (await fs.promises.readdir(tierDir(tier))).filter(f => f.endsWith('.sql.gz'));
    for (const f of files) {
      const full = path.join(tierDir(tier), f);
      try {
        const st = await fs.promises.stat(full);
        if (now - st.mtimeMs > cutoff) {
          await fs.promises.unlink(full);
          removed++;
        }
      } catch (err) {
        console.error(`[Backup] Failed to prune ${full}:`, err);
      }
    }
  }
  return { removed };
}

export interface BackupFileInfo {
  tier: BackupTier;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
}

export async function listBackups(): Promise<BackupFileInfo[]> {
  ensureDirs();
  const all: BackupFileInfo[] = [];
  for (const tier of TIERS) {
    const files = (await fs.promises.readdir(tierDir(tier))).filter(f => f.endsWith('.sql.gz'));
    for (const name of files) {
      try {
        const st = await fs.promises.stat(path.join(tierDir(tier), name));
        all.push({ tier, name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() });
      } catch {}
    }
  }
  all.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return all;
}

/** Resolve a backup name to its absolute path, refusing anything that escapes the backup dirs. */
export function resolveBackupPath(tier: string, name: string): string | null {
  if (!TIERS.includes(tier as BackupTier)) return null;
  const safeName = path.basename(name);
  if (!safeName.endsWith('.sql.gz') || safeName.includes('/') || safeName.includes('\\')) return null;
  const full = path.join(tierDir(tier as BackupTier), safeName);
  if (!fs.existsSync(full)) return null;
  return full;
}

/** Restore a dump into the live database (streamed through gunzip into psql). */
export async function restoreBackup(tier: string, name: string): Promise<void> {
  const full = resolveBackupPath(tier, name);
  if (!full) throw new Error('Backup file not found');

  const cfg = getDbConfig();
  await new Promise<void>((resolve, reject) => {
    const psql = spawn('psql', [
      '-h', cfg.host,
      '-p', cfg.port,
      '-U', cfg.user,
      '-d', cfg.db,
      '-v', 'ON_ERROR_STOP=1',
      '-q'
    ], {
      env: { ...process.env, PGPASSWORD: cfg.password },
      stdio: ['pipe', 'ignore', 'pipe']
    });

    let stderr = '';
    psql.stderr.on('data', (d) => { stderr += d.toString(); });

    fs.createReadStream(full)
      .pipe(zlib.createGunzip())
      .pipe(psql.stdin);

    psql.stdin.on('error', reject);
    psql.on('error', reject);
    psql.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`psql exited with code ${code}: ${stderr.slice(-2000)}`));
    });
  });

  logAuditSafe(`Database restored from backup: ${name}`);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}
