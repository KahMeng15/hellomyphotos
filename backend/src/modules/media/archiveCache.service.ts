import fs from 'fs';
import path from 'path';
import { redis } from '../../config/redis';
import { logger } from '../../utils/logger';
import { CACHE_ROOT } from './cacheTracker.service';

const defaultArchiveDir = fs.existsSync('/app/cache_archive')
  ? '/app/cache_archive'
  : path.resolve(process.cwd(), '../volumes/cache_archive_rw');

/**
 * Root of the long-term archive tier (NAS). Mirror of the hot cache layout:
 *   <root>/transcoded/mp4/<mediaId>.mp4
 *   <root>/transcoded/webm/<mediaId>.webm
 */
export const ARCHIVE_ROOT = path.resolve(process.env.CACHE_ARCHIVE_ROOT || defaultArchiveDir);

/**
 * Redis key holding the epoch-ms timestamp until which the archive is
 * considered unavailable. Probing a hung SMB mount can block the event
 * loop / request handler indefinitely, so after a failed probe we skip
 * all archive I/O for ARCHIVE_RETRY_BACKOFF_MS.
 */
const ARCHIVE_DOWN_KEY = 'cache:archive:down_until';
const PROBE_TIMEOUT_MS = 3000;
const ARCHIVE_RETRY_BACKOFF_MS = 60_000;

function relPathFor(...segments: string[]): string {
  return path.join('transcoded', ...segments);
}

/** Absolute hot-cache path for a transcode file. */
export function hotTranscodePath(kind: 'mp4' | 'webm', mediaId: string): string {
  return path.join(hotRoot(), relPathFor(kind, `${mediaId}.${kind}`));
}

function hotRoot(): string {
  return CACHE_ROOT;
}

function resolveUnder(root: string, rel: string): string | null {
  const resolved = path.resolve(root, rel);
  if (!resolved.startsWith(path.resolve(root) + path.sep)) return null;
  return resolved;
}

export class ArchiveCacheService {
  /**
   * True if the archive is believed to be mounted and writable.
   * Cached for ARCHIVE_RETRY_BACKOFF_MS after a failed probe so a hung NAS
   * cannot stall request handling.
   */
  static async isAvailable(): Promise<boolean> {
    try {
      const untilStr = await redis.get(ARCHIVE_DOWN_KEY);
      if (untilStr && parseInt(untilStr, 10) > Date.now()) return false;
    } catch {
      // Redis down: fall through and probe directly.
    }
    return this.probe();
  }

  private static async probe(): Promise<boolean> {
    try {
      await fs.promises.stat(ARCHIVE_ROOT);
      return true;
    } catch {
      await this.markUnavailable('stat failed');
      return false;
    }
  }

  private static async markUnavailable(reason: string): Promise<void> {
    logger.warn(`[ArchiveCache] Archive unavailable (${reason}); backing off ${ARCHIVE_RETRY_BACKOFF_MS / 1000}s`);
    try {
      await redis.set(ARCHIVE_DOWN_KEY, String(Date.now() + ARCHIVE_RETRY_BACKOFF_MS));
    } catch {}
  }

  /**
   * Absolute archive path for a transcode file, or null on missing/unsafe.
   */
  static async getTranscodePath(kind: 'mp4' | 'webm', mediaId: string): Promise<string | null> {
    if (!(await this.isAvailable())) return null;
    const p = resolveUnder(ARCHIVE_ROOT, relPathFor(kind, `${mediaId}.${kind}`));
    if (!p) return null;
    try {
      await fs.promises.access(p, fs.constants.R_OK);
      return p;
    } catch {
      return null;
    }
  }

  /**
   * Copy an archive file into the hot cache (best-effort, used to promote
   * frequently-served files back to the fast tier). Never throws.
   */
  static async promoteToHot(kind: 'mp4' | 'webm', mediaId: string): Promise<void> {
    try {
      const src = await this.getTranscodePath(kind, mediaId);
      if (!src) return;
      const dest = hotTranscodePath(kind, mediaId);
      if (fs.existsSync(dest)) return;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(src, dest);
      logger.info(`[ArchiveCache] Promoted ${kind}/${mediaId} to hot cache`);
    } catch (err: any) {
      logger.warn(`[ArchiveCache] Promote failed for ${kind}/${mediaId}: ${err.message}`);
      await this.markUnavailable('promote failed');
    }
  }

  /**
   * Copy a freshly transcoded file to the archive (write-through).
   * Fire-and-forget: a failure logs a warning and leaves the file for the
   * host-side reconciler/eviction script to retry — the local copy remains
   * the temporary source of truth. Never throws.
   */
  static async copyToArchive(kind: 'mp4' | 'webm', mediaId: string): Promise<void> {
    try {
      const src = hotTranscodePath(kind, mediaId);
      if (!fs.existsSync(src)) return;
      if (!(await this.isAvailable())) return;
      const dest = resolveUnder(ARCHIVE_ROOT, relPathFor(kind, `${mediaId}.${kind}`));
      if (!dest) return;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      // Write-then-rename so a partially-copied archive file is never served.
      const tmp = `${dest}.tmp-${process.pid}`;
      await fs.promises.copyFile(src, tmp);
      await fs.promises.rename(tmp, dest);
      logger.info(`[ArchiveCache] Archived ${kind}/${mediaId}`);
    } catch (err: any) {
      logger.warn(`[ArchiveCache] Archive copy failed for ${kind}/${mediaId}: ${err.message}`);
      await this.markUnavailable('copy failed');
    }
  }

  /**
   * Delete an archive copy (used on re-transcode so a stale archive file
   * can never shadow the new one). Never throws.
   */
  static async deleteTranscode(kind: 'mp4' | 'webm', mediaId: string): Promise<void> {
    try {
      if (!(await this.isAvailable())) return;
      const p = resolveUnder(ARCHIVE_ROOT, relPathFor(kind, `${mediaId}.${kind}`));
      if (!p) return;
      await fs.promises.unlink(p);
    } catch (err: any) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`[ArchiveCache] Archive delete failed for ${kind}/${mediaId}: ${err.message}`);
      }
    }
  }
}
