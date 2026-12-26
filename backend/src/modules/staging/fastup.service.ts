import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { query } from '../../config/db';
import { redis, deleteKeysByPattern } from '../../config/redis';
import { STAGING_ROOT, MEDIA_ROOT, CACHE_ROOT } from '../../utils/mediaPath';
import { sanitizeSessionId } from './staging.service';
import { invalidateShareCache } from '../../utils/auth';
import { getClientIp } from '../../utils/getIp';
import { thumbnailQueue } from '../../queue/thumbnailQueue';
import { metadataQueue } from '../../queue/metadataQueue';
import { smartSearchQueue } from '../../queue/smartSearchQueue';
import { faceDetectionQueue } from '../../queue/faceDetectionQueue';

/**
 * Computes a key-derived hash for secure at-rest token storage and lookup.
 */
export function hashToken(token: string): string {
  const salt = process.env.SESSION_SECRET || 'fastup_token_salt';
  return crypto.scryptSync(token.trim(), salt, 32).toString('hex');
}

export interface PredefinedSettings {
  serverUrl?: string;
  sessionId?: string;
  uploadFormat?: 'JPEG_ONLY' | 'RAW_ONLY' | 'RAW_PLUS_JPEG';
  autoUpload?: boolean;
  wifiOnly?: boolean;
}

export interface CreateOtpParams {
  photographerName: string;
  folderPath: string;
  scopes?: string[];
  validityHours?: number;
  settings?: PredefinedSettings;
  userId?: string | null;
}

export interface ReconcileResult {
  sessionId: string;
  targetMediaFolder: string;
  stagingCount: number;
  mediaCount: number;
  matchedCount: number;
  matchPercentage: number;
  unmatchedStaging: Array<{
    id: string;
    fileName: string;
    sizeBytes: number;
    mimeType: string;
    dateTimeOriginal: string | null;
    model: string | null;
    createdAt: string;
  }>;
  matchedPairs: Array<{
    stagingId: string;
    stagingFileName: string;
    mediaId: string;
    mediaFileName: string;
    matchType: 'EXACT_EXIF' | 'APPROX_EXIF' | 'FILENAME_BASE' | 'CAMERA_TOKEN' | 'FILENAME_TIME';
    dateTimeOriginal: string | null;
  }>;
}

/**
 * Checks if an IP is a local Docker bridge network, Docker for Mac VM gateway, or loopback.
 */
export function isDockerOrInternalIp(ip: string): boolean {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/, '').trim();
  // Docker Desktop Mac gateway (192.168.65.0/24)
  if (clean.startsWith('192.168.65.')) return true;
  // Docker bridge networks (172.16.0.0 - 172.31.255.255)
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(clean)) return true;
  // Localhost
  if (clean === '127.0.0.1' || clean === '::1' || clean === 'localhost') return true;
  return false;
}

/**
 * Checks if an IP is in RFC 1918 private space.
 */
export function isPrivateIp(ip: string): boolean {
  if (!ip) return false;
  const clean = ip.replace(/^::ffff:/, '').trim();
  if (clean.startsWith('10.') || clean.startsWith('192.168.') || /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Resolves the client IP accurately using verified proxy-aware IP resolution (Fastify trustProxy).
 * If explicitIp or device header is provided (e.g. from local camera tether), it is only used
 * for diagnostic/activity logging, while ensuring fallback to proxy-verified IP.
 */
export function resolveClientIp(request: any, explicitIp?: string): string {
  // Use proxy-aware verified client IP as the trusted source of truth
  const verifiedIp = request ? getClientIp(request) : '127.0.0.1';

  // If request comes from private network or localhost, and device provided its own LAN IP,
  // allow it for display/telemetry purposes.
  if (isPrivateIp(verifiedIp) || verifiedIp === '127.0.0.1' || verifiedIp === 'localhost') {
    if (explicitIp && explicitIp.trim() && !isDockerOrInternalIp(explicitIp.trim())) {
      return explicitIp.trim();
    }
    const deviceHeader = (request?.headers?.['x-device-ip'] || request?.headers?.['x-client-ip'] || request?.headers?.['x-client-local-ip']) as string | undefined;
    if (deviceHeader && deviceHeader.trim() && !isDockerOrInternalIp(deviceHeader.trim())) {
      return deviceHeader.trim();
    }
  }

  return verifiedIp;
}

export class ScopeSecurity {
  /**
   * Escapes SQL LIKE wildcards (%, _, \) so folder names containing underscores
   * or percent signs are matched literally when used with ESCAPE '\'.
   */
  static escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/g, '\\$&');
  }

  /**
   * Normalizes a folder path: removes leading/trailing slashes, resolves empty to '',
   * cleans any '..' or '.' segments to prevent path traversal.
   */
  static normalizePath(folderPath: string | null | undefined): string {
    if (!folderPath) return '';
    return folderPath
      .replace(/\\/g, '/')
      .split('/')
      .map(s => s.trim())
      .filter(s => s && s !== '.' && s !== '..')
      .join('/');
  }

  /**
   * Resolves the effective scopes for a photographer.
   * If scopes contains '*' or '/' or is empty when explicitly permitted root, root is allowed.
   * If no scopes, falls back to [folder_path].
   */
  static getEffectiveScopes(scopeFolders?: string[] | null, defaultFolder?: string | null): string[] {
    const raw = (scopeFolders && scopeFolders.length > 0)
      ? scopeFolders
      : (defaultFolder ? [defaultFolder] : []);
    const clean = raw.map(s => this.normalizePath(s)).filter(s => s !== undefined);
    return clean.length > 0 ? clean : [''];
  }

  /**
   * Checks if a target path is strictly within the allowed scopes (or identical to a scope).
   * Photographers have READ + WRITE + UPLOAD + CREATE permissions inside allowed paths.
   */
  static isPathAllowed(targetPath: string, allowedScopes: string[]): boolean {
    if (!allowedScopes || allowedScopes.length === 0) return false;
    const target = this.normalizePath(targetPath);
    for (const scope of allowedScopes) {
      const s = this.normalizePath(scope);
      if (s === '*' || s === '' || s === '/') return true; // Unrestricted root access
      if (target === s) return true;
      if (target.startsWith(s + '/')) return true; // Subfolder inside scope
    }
    return false;
  }

  /**
   * Checks if a path is an ancestor (parent) of any allowed scope.
   * Ancestors must be visible so FastUp can navigate from Root -> ancestor -> scoped folder,
   * but WRITE/SELECT/CREATE permissions MUST be denied for ancestors.
   */
  static isPathAncestor(targetPath: string, allowedScopes: string[]): boolean {
    if (!allowedScopes || allowedScopes.length === 0) return false;
    const target = this.normalizePath(targetPath);
    for (const scope of allowedScopes) {
      const s = this.normalizePath(scope);
      if (s === '*' || s === '' || s === '/') return false; // Already allowed, not ancestor
      if (target === '') return true; // Root is ancestor of any specific scope
      if (s.startsWith(target + '/')) return true;
    }
    return false;
  }

  /**
   * Filters all system folders so that ONLY:
   * 1. Scoped folders and their descendants (allowed read/write)
   * 2. Ancestor folders leading down from root to the scopes (read-only navigation)
   * are returned.
   * ANY folder outside the scope and not an ancestor is completely omitted!
   */
  static filterAccessibleFolders(allFolders: string[], allowedScopes: string[]): string[] {
    const effective = allowedScopes.map(s => this.normalizePath(s));
    if (effective.includes('*') || effective.includes('')) {
      return allFolders.map(s => this.normalizePath(s)).sort();
    }
    const result = new Set<string>();
    // Always include ancestors leading to scopes
    for (const scope of effective) {
      if (!scope) continue;
      const parts = scope.split('/');
      for (let i = 1; i <= parts.length; i++) {
        result.add(parts.slice(0, i).join('/'));
      }
    }
    // Also include any folders in allFolders that are inside scope or ancestors of scope
    for (const f of allFolders) {
      const norm = this.normalizePath(f);
      if (!norm) continue;
      if (this.isPathAllowed(norm, effective) || this.isPathAncestor(norm, effective)) {
        result.add(norm);
      }
    }
    return Array.from(result).sort();
  }
}

interface PurgeJob {
  sessionId: string;
  status: 'running' | 'done' | 'failed';
  phase: 'preparing' | 'thumbnails' | 'database' | 'directory' | 'caches' | 'complete';
  total: number;
  processed: number;
  // Whole-job progress in [0, 100], spanning every phase so the bar never stalls at a plateau.
  percent: number;
  deletedCount: number;
  error: string | null;
  startedAt: number;
  // Watchdog bookkeeping: last poll signature + timestamp so a hung job
  // (e.g. wedged Redis socket) is failed instead of polling forever.
  lastWatchdogKey: string | null;
  lastWatchdogAt: number;
}

// A purge that shows no forward progress for this long (or that outlives the
// hard cap) is presumed hung; observed real purges completed within ~223 s.
const PURGE_WATCHDOG_STALL_MS = 120_000;
const PURGE_WATCHDOG_MAX_MS = 10 * 60_000;

/**
 * Raised when a purge target has staging rows with no published twin.
 * The route maps this to HTTP 409 so the UI can offer an explicit override.
 */
export class StagingOnlySessionError extends Error {
  stagingOnlyCount: number;
  constructor(message: string, stagingOnlyCount: number) {
    super(message);
    this.name = 'StagingOnlySessionError';
    this.stagingOnlyCount = stagingOnlyCount;
  }
}

// Underscore-vs-space insensitive comparison, so the published-twin guard
// cannot be fooled by the publish rename (A_B staging vs "A B" media).
function normalizeSessionKey(p: string): string {
  return p.replace(/[_\s]+/g, '_').toLowerCase();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

/**
 * Cache-tail helper shared by purge/relink/toggle. A wedged Redis socket (e.g.
 * after a Redis restart with connections predating it) can leave these awaits
 * pending indefinitely; a try/catch does not protect against a hang. Race with
 * a timeout and treat failure/timeout as non-fatal — cache staleness self-heals
 * via TTL.
 */
async function invalidateFastUpCaches(context: string): Promise<void> {
  invalidateShareCache();
  try {
    await withTimeout(Promise.all([
      deleteKeysByPattern('folder_dirs_v2:*'),
      deleteKeysByPattern('share:dirs:*'),
      redis.del('cache:staging:folders')
    ]), 5_000, 'Cache invalidation');
  } catch (err: any) {
    console.warn(`[FastUpService] ${context} cache invalidation failed/timed out (non-fatal): ${err?.message || err}`);
  }
}

// Weights of each phase as a share of the whole purge job.
// Thumbnails: the bulk of files, reported per file.
// Database DELETE + recursive directory removal: the actually slow parts, so they
// get real weight (25% + 30%) instead of the bar sitting at ~99% while they run.
const PURGE_PHASE_WEIGHTS: Record<Exclude<PurgeJob['phase'], 'complete'>, [number, number]> = {
  preparing: [0, 0.02],
  thumbnails: [0.02, 0.42],
  database: [0.42, 0.67],
  directory: [0.67, 0.97],
  caches: [0.97, 1]
};

export class FastUpService {
  private static cacheDiskSizeRefresh: Promise<number> | null = null;
  private static cacheDiskStaleSeeded = false;
  private static purgeJobs = new Map<string, PurgeJob>();

  /**
   * Generates a 6-digit numeric OTP and pre-allocates a photographer session with scope.
   */
  static async createOtp(params: CreateOtpParams) {
    const safeFolderPath = ScopeSecurity.normalizePath(params.folderPath);
    if (!safeFolderPath) {
      throw new Error('Valid folder path is required');
    }
    const photogName = (params.photographerName || 'Photographer').trim();
    const validityHours = Math.max(1, Math.min(params.validityHours || 24, 720)); // 1 hour to 30 days

    const rawScopes = (params.scopes && params.scopes.length > 0) ? params.scopes : [safeFolderPath];
    const cleanScopes = rawScopes.map(s => ScopeSecurity.normalizePath(s)).filter(Boolean);
    const finalScopes = cleanScopes.length > 0 ? cleanScopes : [safeFolderPath];

    // Generate cryptographically secure 6-digit numeric code
    const randomNum = crypto.randomInt(100000, 999999);
    const otpCode = randomNum.toString();

    // Generate persistent bearer token and its SHA-256 hash
    const token = 'ph_tok_' + crypto.randomBytes(24).toString('hex');
    const tokenHash = hashToken(token);

    const expiresAt = new Date(Date.now() + validityHours * 3600 * 1000);
    const otpExpiresAt = new Date(Date.now() + 3600 * 1000); // OTP must be claimed within 1 hour

    const predefined = params.settings || {};
    if (!predefined.sessionId) {
      predefined.sessionId = safeFolderPath;
    }

    const res = await query(
      `INSERT INTO photographer_tokens 
       (token, token_hash, otp_code, otp_expires_at, photographer_name, folder_path, scope_folders, settings_json, is_active, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10)
       RETURNING id, token, otp_code, photographer_name, folder_path, scope_folders, settings_json, is_active, expires_at, created_at`,
      [
        token,
        tokenHash,
        otpCode,
        otpExpiresAt,
        photogName,
        safeFolderPath,
        finalScopes,
        JSON.stringify(predefined),
        expiresAt,
        params.userId || null
      ]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      otpCode: row.otp_code,
      photographerName: row.photographer_name,
      folderPath: row.folder_path,
      scopes: row.scope_folders,
      expiresAt: row.expires_at,
      settings: row.settings_json
    };
  }

  /**
   * Claims a 6-digit OTP code from FastUp, marking the code consumed
   * and returning the persistent token, allowed scopes, and predefined settings.
   */
  static async claimOtp(otpCode: string, ipAddress?: string) {
    const cleanCode = (otpCode || '').replace(/\D/g, '').trim();
    if (cleanCode.length !== 6) {
      throw new Error('OTP code must be 6 digits');
    }

    const res = await query(
      `SELECT id, token, otp_code, otp_expires_at, photographer_name, folder_path, scope_folders, settings_json, is_active, expires_at 
       FROM photographer_tokens 
       WHERE otp_code = $1 
       LIMIT 1`,
      [cleanCode]
    );

    if (res.rows.length === 0) {
      throw new Error('Invalid OTP code. Please check the 6 digits and try again.');
    }

    const row = res.rows[0];

    if (!row.is_active) {
      throw new Error('This photographer session is disabled. Please contact the administrator.');
    }

    if (row.expires_at && new Date(row.expires_at) <= new Date()) {
      throw new Error('This photographer session has expired.');
    }

    if (row.otp_expires_at && new Date(row.otp_expires_at) <= new Date()) {
      throw new Error('This OTP code has expired. Please generate a new code in HelloMyPhotos.');
    }

    // Invalidate the OTP code so it cannot be claimed twice, update last_seen_at
    await query(
      `UPDATE photographer_tokens 
       SET otp_code = NULL, last_seen_at = NOW() 
       WHERE id = $1`,
      [row.id]
    );

    // Log connection / pairing event
    FastUpService.logActivity({
      eventType: 'pairing',
      photographerName: row.photographer_name,
      folderPath: row.folder_path,
      ipAddress: ipAddress || null,
      status: 'success',
      details: { tokenPreview: row.token.slice(0, 10) + '...' }
    }).catch(() => {});

    const settings = row.settings_json || {};
    const effectiveScopes = ScopeSecurity.getEffectiveScopes(row.scope_folders, row.folder_path);

    return {
      token: row.token,
      photographerName: row.photographer_name,
      folderPath: row.folder_path,
      scopes: effectiveScopes,
      settings: {
        serverUrl: settings.serverUrl || '',
        sessionId: row.folder_path,
        uploadFormat: settings.uploadFormat || 'JPEG_ONLY',
        autoUpload: settings.autoUpload ?? true,
        wifiOnly: settings.wifiOnly ?? false
      }
    };
  }

  /**
   * Lists all photographer tokens and their live status including scope.
   */
  static async listTokens() {
    const res = await query(
      `SELECT id, token, otp_code, otp_expires_at, photographer_name, folder_path, scope_folders, settings_json, is_active, expires_at, last_seen_at, created_at 
       FROM photographer_tokens 
       ORDER BY created_at DESC 
       LIMIT 100`
    );

    const now = new Date();
    return res.rows.map(row => {
      const isExpired = Boolean(row.expires_at && new Date(row.expires_at) <= now);
      const isOtpExpired = Boolean(row.otp_code && row.otp_expires_at && new Date(row.otp_expires_at) <= now);
      const isOnline = Boolean(row.last_seen_at && (now.getTime() - new Date(row.last_seen_at).getTime()) <= 3 * 60 * 1000);

      let connectionStatus = 'offline';
      if (!row.is_active) {
        connectionStatus = 'disabled';
      } else if (isExpired) {
        connectionStatus = 'expired';
      } else if (row.otp_code) {
        connectionStatus = isOtpExpired ? 'otp_expired' : 'pending_claim';
      } else if (isOnline) {
        connectionStatus = 'online';
      } else {
        connectionStatus = 'offline';
      }

      return {
        id: row.id,
        tokenPreview: row.token.slice(0, 10) + '...' + row.token.slice(-4),
        hasPendingOtp: Boolean(row.otp_code && !isOtpExpired),
        otpCode: row.otp_code,
        otpExpiresAt: row.otp_expires_at,
        isOtpExpired,
        photographerName: row.photographer_name,
        folderPath: row.folder_path,
        scopes: ScopeSecurity.getEffectiveScopes(row.scope_folders, row.folder_path),
        isActive: row.is_active && !isExpired,
        isOnline,
        connectionStatus,
        expiresAt: row.expires_at,
        lastSeenAt: row.last_seen_at,
        createdAt: row.created_at,
        settings: row.settings_json
      };
    });
  }

  /**
   * Toggles active/disabled status for a photographer session.
   * Supports both database UUID id and raw token string.
   */
  static async toggleTokenActive(identifier: string, isActive?: boolean) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
    const whereCol = isUuid ? 'id' : 'token';
    let res;
    if (typeof isActive === 'boolean') {
      res = await query(
        `UPDATE photographer_tokens SET is_active = $1 WHERE ${whereCol} = $2 RETURNING id, is_active, photographer_name, folder_path`,
        [isActive, identifier]
      );
    } else {
      res = await query(
        `UPDATE photographer_tokens SET is_active = NOT is_active WHERE ${whereCol} = $1 RETURNING id, is_active, photographer_name, folder_path`,
        [identifier]
      );
    }

    if (res.rows.length === 0) throw new Error('Photographer token not found');

    const updated = res.rows[0];
    FastUpService.logActivity({
      eventType: 'connection',
      photographerName: updated.photographer_name,
      folderPath: updated.folder_path,
      status: updated.is_active ? 'active' : 'failed',
      details: { action: updated.is_active ? 'session_enabled' : 'session_disabled' }
    }).catch(() => {});

    return {
      id: updated.id,
      isActive: updated.is_active
    };
  }

  /**
   * Generates a new 6-digit OTP code for an existing photographer token session.
   */
  static async refreshOtp(tokenId: string, validityHours: number = 24) {
    const newOtp = crypto.randomInt(100000, 999999).toString();
    const hours = Math.max(1, validityHours || 24);
    const res = await query(
      `UPDATE photographer_tokens 
       SET otp_code = $1, 
           otp_expires_at = NOW() + INTERVAL '1 hour' * $2, 
           is_active = true 
       WHERE id = $3 
       RETURNING id, otp_code, otp_expires_at, photographer_name, folder_path`,
      [newOtp, hours, tokenId]
    );
    if (res.rows.length === 0) throw new Error('Photographer token not found');

    FastUpService.logActivity({
      eventType: 'pairing',
      photographerName: res.rows[0].photographer_name,
      folderPath: res.rows[0].folder_path,
      status: 'active',
      details: { action: 'otp_refreshed', otpPreview: newOtp }
    }).catch(() => {});

    return {
      id: res.rows[0].id,
      otpCode: res.rows[0].otp_code,
      otpExpiresAt: res.rows[0].otp_expires_at
    };
  }

  /**
   * Updates an existing photographer session's settings, name, and folder scope.
   */
  static async updateToken(tokenId: string, updates: {
    photographerName?: string;
    folderPath?: string;
    scopes?: string[];
    settings?: any;
    validityHours?: number;
  }) {
    const currentRes = await query(`SELECT * FROM photographer_tokens WHERE id = $1`, [tokenId]);
    if (currentRes.rows.length === 0) throw new Error('Photographer token not found');
    const current = currentRes.rows[0];

    const newName = updates.photographerName?.trim() || current.photographer_name;
    const newFolder = updates.folderPath ? ScopeSecurity.normalizePath(updates.folderPath) : current.folder_path;
    let newScopes = current.scope_folders || (current.folder_path ? [current.folder_path] : []);
    if (updates.scopes && updates.scopes.length > 0) {
      newScopes = updates.scopes.map(s => ScopeSecurity.normalizePath(s)).filter(Boolean);
    } else if (updates.folderPath && (!current.scope_folders || current.scope_folders.length <= 1)) {
      newScopes = [newFolder];
    }

    const mergedSettings = {
      ...(current.settings_json || {}),
      ...(updates.settings || {})
    };

    let newExpiresAt = current.expires_at;
    if (updates.validityHours && updates.validityHours > 0) {
      newExpiresAt = new Date(Date.now() + updates.validityHours * 3600 * 1000).toISOString();
    }

    const res = await query(
      `UPDATE photographer_tokens 
       SET photographer_name = $1, 
           folder_path = $2, 
           scope_folders = $3,
           settings_json = $4, 
           expires_at = $5 
       WHERE id = $6 
       RETURNING id, photographer_name, folder_path, scope_folders, settings_json, is_active, expires_at`,
      [newName, newFolder, newScopes, JSON.stringify(mergedSettings), newExpiresAt, tokenId]
    );

    const updated = res.rows[0];
    return {
      ...updated,
      scopes: ScopeSecurity.getEffectiveScopes(updated.scope_folders, updated.folder_path)
    };
  }

  /**
   * Revokes or deletes a photographer's token immediately.
   * Supports database UUID id, raw token string, or token hash.
   */
  static async revokeToken(identifier: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
    let res;
    if (isUuid) {
      res = await query(
        `DELETE FROM photographer_tokens WHERE id = $1 RETURNING id, photographer_name, folder_path`,
        [identifier]
      );
    } else {
      const tHash = hashToken(identifier);
      res = await query(
        `DELETE FROM photographer_tokens WHERE token = $1 OR token_hash = $2 RETURNING id, photographer_name, folder_path`,
        [identifier, tHash]
      );
    }
    if (res.rows.length > 0) {
      const deleted = res.rows[0];
      FastUpService.logActivity({
        eventType: 'connection',
        photographerName: deleted.photographer_name,
        folderPath: deleted.folder_path,
        status: 'failed',
        details: { action: 'token_permanently_revoked' }
      }).catch(() => {});
      return true;
    }
    return false;
  }

  /**
   * Logs a FastUp activity event (connection, pairing, or upload).
   */
  static async logActivity(entry: {
    eventType: 'connection' | 'pairing' | 'upload_completed' | 'upload_failed';
    photographerName?: string | null;
    folderPath?: string | null;
    fileName?: string | null;
    fileSizeBytes?: number | null;
    ipAddress?: string | null;
    status: 'success' | 'failed' | 'active' | 'in_progress';
    details?: any;
  }) {
    try {
      await query(
        `INSERT INTO fastup_activity_logs 
         (event_type, photographer_name, folder_path, file_name, file_size_bytes, ip_address, status, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          entry.eventType,
          entry.photographerName || 'Photographer',
          entry.folderPath || null,
          entry.fileName || null,
          entry.fileSizeBytes || null,
          entry.ipAddress || null,
          entry.status,
          JSON.stringify(entry.details || {})
        ]
      );
    } catch (e: any) {
      console.warn('[FastUpService] Failed to log activity:', e.message);
    }
  }

  /**
   * Calculates disk usage of a directory recursively.
   */
  static async getDirectorySizeBytes(dirPath: string): Promise<number> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 0;
      throw error;
    }

    let total = 0;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await this.getDirectorySizeBytes(full);
      } else if (entry.isFile()) {
        const stat = await fs.promises.stat(full);
        total += stat.size;
      }
    }
    return total;
  }

  private static async refreshCacheDiskBytes(): Promise<number> {
    if (this.cacheDiskSizeRefresh) return this.cacheDiskSizeRefresh;

    const refresh = (async () => {
      const [size1080, size480] = await Promise.all([
        this.getDirectorySizeBytes(path.join(CACHE_ROOT, '1080p')),
        this.getDirectorySizeBytes(path.join(CACHE_ROOT, '480p'))
      ]);
      const size = size1080 + size480;
      try {
        await Promise.all([
          redis.set('cache:fastup:cache_disk_bytes', String(size), 'EX', 300),
          redis.set('cache:fastup:cache_disk_bytes:stale', String(size), 'EX', 86400)
        ]);
      } catch (error) {
        console.warn('[FastUpService] Failed to cache cache-disk usage:', error);
      }
      return size;
    })();

    this.cacheDiskSizeRefresh = refresh;
    try {
      return await refresh;
    } finally {
      this.cacheDiskSizeRefresh = null;
    }
  }

  /**
   * Retrieves comprehensive storage, upload, and queue processing stats.
   * Supports filtering by active session / folder path, and includes a breakdown across all sessions.
   */
  static async getStats(sessionFilter?: string) {
    const cleanSession = sessionFilter?.trim() || null;
    const escapedSession = cleanSession ? ScopeSecurity.escapeLikePattern(cleanSession) : null;
    const filterClause = cleanSession ? ` AND (folder_path = $1 OR folder_path LIKE $2 ESCAPE '\\')` : '';
    const filterParams = cleanSession ? [cleanSession, `${escapedSession}/%`] : [];

    // 1. Storage metrics from DB
    const [stagingDbRes, mediaDbRes] = await Promise.all([
      query(`SELECT COUNT(*)::int as count, COALESCE(SUM(size_bytes), 0)::bigint as total_bytes FROM media_files WHERE is_staged = true${filterClause}`, filterParams),
      query(`SELECT COUNT(*)::int as count, COALESCE(SUM(size_bytes), 0)::bigint as total_bytes FROM media_files WHERE (is_staged = false OR is_staged IS NULL)${filterClause}`, filterParams)
    ]);

    // Serve stale cache-size data while refreshing it, so polling requests don't all walk the cache tree.
    let stagingDiskBytes = Number(stagingDbRes.rows[0].total_bytes);
    let cacheDiskBytes = 0;
    const cacheSizeKey = 'cache:fastup:cache_disk_bytes';
    const staleCacheSizeKey = `${cacheSizeKey}:stale`;
    try {
      const cachedSize = await redis.get(cacheSizeKey);
      if (cachedSize !== null) {
        const parsedSize = Number(cachedSize);
        if (Number.isFinite(parsedSize) && parsedSize >= 0) {
          cacheDiskBytes = parsedSize;
          if (!this.cacheDiskStaleSeeded) {
            try {
              await redis.set(staleCacheSizeKey, String(parsedSize), 'EX', 86400);
              this.cacheDiskStaleSeeded = true;
            } catch (error) {
              console.warn('[FastUpService] Failed to seed stale cache-disk usage:', error);
            }
          }
        } else {
          cacheDiskBytes = await this.refreshCacheDiskBytes();
        }
      } else {
        const staleSize = await redis.get(staleCacheSizeKey);
        const parsedStaleSize = staleSize === null ? Number.NaN : Number(staleSize);
        if (Number.isFinite(parsedStaleSize) && parsedStaleSize >= 0) {
          cacheDiskBytes = parsedStaleSize;
          void this.refreshCacheDiskBytes().catch(error => {
            console.error('[FastUpService] Failed to refresh cache-disk usage:', error);
          });
        } else {
          cacheDiskBytes = await this.refreshCacheDiskBytes();
        }
      }
    } catch (error) {
      console.warn('[FastUpService] Redis cache lookup failed; calculating cache-disk usage:', error);
      cacheDiskBytes = await this.refreshCacheDiskBytes();
    }

    // 3. Upload & Queue Processing counts
    const [
      uploads24hRes,
      metadataRes,
      thumbRes,
      mlRes,
      failedFilesRes,
      connLogsRes,
      transfersRes,
      sessionsRes,
      tokensRes
    ] = await Promise.all([
      query(`SELECT COUNT(*)::int as count FROM media_files WHERE is_staged = true AND created_at > NOW() - INTERVAL '24 hours'${filterClause}`, filterParams),
      query(`SELECT COUNT(*)::int as total, COUNT(exif_json)::int as completed, COUNT(*) FILTER (WHERE failed_attempts > 0 OR processing_error IS NOT NULL)::int as failed FROM media_files WHERE is_staged = true${filterClause}`, filterParams),
      query(`SELECT COUNT(*)::int as total, COUNT(*) FILTER (WHERE has_1080p AND has_thumbnail)::int as completed, COUNT(*) FILTER (WHERE failed_attempts > 0 OR processing_error IS NOT NULL)::int as failed FROM media_files WHERE is_staged = true AND mime_type LIKE 'image/%'${filterClause}`, filterParams),
      query(`SELECT COUNT(*)::int as total, COUNT(clip_embedding)::int as completed FROM media_files WHERE is_staged = true AND mime_type LIKE 'image/%'${filterClause}`, filterParams),
      query(`SELECT id, folder_path, file_name, mime_type, size_bytes, failed_attempts, processing_error, updated_at 
             FROM media_files 
             WHERE is_staged = true AND (failed_attempts > 0 OR processing_error IS NOT NULL)${filterClause} 
             ORDER BY updated_at DESC 
             LIMIT 50`, filterParams),
      query(`SELECT id, event_type, photographer_name, folder_path, ip_address, status, details, created_at 
             FROM fastup_activity_logs 
             WHERE event_type IN ('connection', 'pairing')${filterClause} 
             ORDER BY created_at DESC 
             LIMIT 20`, filterParams).catch(() => ({ rows: [] })),
      query(`SELECT id, folder_path, file_name, mime_type, size_bytes,
                    has_1080p, has_thumbnail, blurhash, failed_attempts, processing_error, created_at 
             FROM media_files 
             WHERE is_staged = true${filterClause} 
             ORDER BY created_at DESC 
             LIMIT 40`, filterParams).catch(() => ({ rows: [] })),
      query(`
        SELECT 
          folder_path,
          COUNT(*)::int as file_count,
          COALESCE(SUM(size_bytes), 0)::bigint as total_bytes,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int as uploads_24h,
          COUNT(*) FILTER (WHERE has_1080p AND has_thumbnail)::int as completed_thumbs,
          COUNT(*) FILTER (WHERE exif_json IS NOT NULL)::int as completed_exif,
          COUNT(*) FILTER (WHERE clip_embedding IS NOT NULL)::int as completed_ai,
          COUNT(*) FILTER (WHERE failed_attempts > 0 OR processing_error IS NOT NULL)::int as failed_count,
          MAX(created_at) as last_uploaded_at
        FROM media_files
        WHERE is_staged = true
        GROUP BY folder_path
        ORDER BY last_uploaded_at DESC NULLS LAST, file_count DESC
      `).catch(() => ({ rows: [] })),
      query(`SELECT photographer_name, folder_path, is_active, last_seen_at FROM photographer_tokens`).catch(() => ({ rows: [] }))
    ]);

    // BullMQ active counts
    let activeUploads = 0;
    try {
      const [metaCounts, thumbCounts] = await Promise.all([
        metadataQueue.getJobCounts('active', 'waiting'),
        thumbnailQueue.getJobCounts('active', 'waiting')
      ]);
      activeUploads = (metaCounts.active || 0) + (thumbCounts.active || 0);
    } catch {}

    // Build session breakdown map
    const sessionMap = new Map<string, any>();
    for (const r of sessionsRes.rows) {
      sessionMap.set(r.folder_path, {
        folderPath: r.folder_path,
        fileCount: Number(r.file_count || 0),
        sizeBytes: Number(r.total_bytes || 0),
        uploads24h: Number(r.uploads_24h || 0),
        completedThumbs: Number(r.completed_thumbs || 0),
        completedExif: Number(r.completed_exif || 0),
        completedAi: Number(r.completed_ai || 0),
        failedCount: Number(r.failed_count || 0),
        lastUploadedAt: r.last_uploaded_at,
        photographerName: null,
        isActive: false,
        lastSeenAt: null
      });
    }

    for (const t of tokensRes.rows) {
      if (sessionMap.has(t.folder_path)) {
        const item = sessionMap.get(t.folder_path);
        if (!item.photographerName) item.photographerName = t.photographer_name;
        item.isActive = item.isActive || t.is_active;
        if (!item.lastSeenAt || (t.last_seen_at && new Date(t.last_seen_at) > new Date(item.lastSeenAt))) {
          item.lastSeenAt = t.last_seen_at;
        }
      } else {
        sessionMap.set(t.folder_path, {
          folderPath: t.folder_path,
          fileCount: 0,
          sizeBytes: 0,
          uploads24h: 0,
          completedThumbs: 0,
          completedExif: 0,
          completedAi: 0,
          failedCount: 0,
          lastUploadedAt: null,
          photographerName: t.photographer_name,
          isActive: t.is_active,
          lastSeenAt: t.last_seen_at
        });
      }
    }

    const sessions = Array.from(sessionMap.values()).sort((a, b) => {
      if (b.fileCount !== a.fileCount) return b.fileCount - a.fileCount;
      return a.folderPath.localeCompare(b.folderPath);
    });

    return {
      selectedSession: cleanSession,
      sessions,
      storage: {
        staging: {
          fileCount: stagingDbRes.rows[0].count,
          sizeBytes: Number(stagingDbRes.rows[0].total_bytes),
          diskBytes: stagingDiskBytes
        },
        media: {
          fileCount: mediaDbRes.rows[0].count,
          sizeBytes: Number(mediaDbRes.rows[0].total_bytes)
        },
        cache: {
          sizeBytes: cacheDiskBytes
        }
      },
      uploads: {
        totalStaged: stagingDbRes.rows[0].count,
        uploadsLast24h: uploads24hRes.rows[0].count,
        activeProcessing: activeUploads
      },
      pipelines: {
        metadata: {
          total: metadataRes.rows[0].total,
          completed: metadataRes.rows[0].completed,
          failed: metadataRes.rows[0].failed,
          pending: Math.max(0, metadataRes.rows[0].total - metadataRes.rows[0].completed - metadataRes.rows[0].failed)
        },
        thumbnails: {
          total: thumbRes.rows[0].total,
          completed: thumbRes.rows[0].completed,
          failed: thumbRes.rows[0].failed,
          pending: Math.max(0, thumbRes.rows[0].total - thumbRes.rows[0].completed - thumbRes.rows[0].failed)
        },
        mlSmartSearch: {
          total: mlRes.rows[0].total,
          completed: mlRes.rows[0].completed,
          pending: Math.max(0, mlRes.rows[0].total - mlRes.rows[0].completed)
        }
      },
      failedJobs: failedFilesRes.rows.map((r: any) => ({
        id: r.id,
        folderPath: r.folder_path,
        fileName: r.file_name,
        mimeType: r.mime_type,
        sizeBytes: Number(r.size_bytes),
        failedAttempts: r.failed_attempts,
        error: r.processing_error,
        updatedAt: r.updated_at
      })),
      connectionLogs: connLogsRes.rows.map((r: any) => ({
        id: r.id,
        eventType: r.event_type,
        photographerName: r.photographer_name,
        folderPath: r.folder_path,
        ipAddress: r.ip_address,
        status: r.status,
        details: r.details,
        createdAt: r.created_at
      })),
      transferLogs: transfersRes.rows.map((r: any) => {
        let status = 'uploaded';
        let statusLabel = 'Uploaded (Thumbnailing)';
        if (r.failed_attempts > 0 || r.processing_error) {
          status = 'failed';
          statusLabel = r.processing_error || 'Processing Failed';
        } else if (r.has_1080p && r.has_thumbnail) {
          status = 'completed';
          statusLabel = 'Transferred & Processed';
        }

        return {
          id: r.id,
          fileName: r.file_name,
          folderPath: r.folder_path,
          mimeType: r.mime_type,
          sizeBytes: Number(r.size_bytes),
          status,
          statusLabel,
          createdAt: r.created_at
        };
      })
    };
  }

  /**
   * Retrieves the current notice settings for staging / FastUp live folders.
   */
  static async getStagingNotice() {
    try {
      const res = await query(`SELECT value FROM admin_settings WHERE key = 'fastup_staging_notice'`);
      const fallback = {
        enabled: true,
        title: 'Realtime Photo Sync in Progress',
        message: 'Note that the photos in this app are being synced in realtime and are not filtered or edited yet. Please return during a later time for the final images. For any enquiries about these photos, you may contact the photographer.'
      };
      return res.rows.length > 0 && res.rows[0].value ? { ...fallback, ...res.rows[0].value } : fallback;
    } catch {
      return {
        enabled: true,
        title: 'Realtime Photo Sync in Progress',
        message: 'Note that the photos in this app are being synced in realtime and are not filtered or edited yet. Please return during a later time for the final images. For any enquiries about these photos, you may contact the photographer.'
      };
    }
  }

  /**
   * Updates notice settings for staging / FastUp live folders.
   */
  static async updateStagingNotice(settings: { enabled: boolean; title: string; message: string }) {
    const payload = {
      enabled: settings.enabled !== false,
      title: (settings.title || 'Realtime Photo Sync in Progress').trim(),
      message: (settings.message || '').trim()
    };
    await query(`
      INSERT INTO admin_settings (key, value, updated_at)
      VALUES ('fastup_staging_notice', $1::jsonb, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `, [JSON.stringify(payload)]);
    return payload;
  }

  /**
   * Retry failed media processing jobs.
   */
  static async retryFailedJobs() {
    const failedFiles = await query(
      `SELECT id, folder_path, file_name, mime_type FROM media_files 
       WHERE is_staged = true AND (failed_attempts > 0 OR processing_error IS NOT NULL)`
    );

    await query(
      `UPDATE media_files 
       SET failed_attempts = 0, processing_error = NULL, updated_at = NOW() 
       WHERE is_staged = true AND (failed_attempts > 0 OR processing_error IS NOT NULL)`
    );

    // Re-dispatch to thumbnailQueue and metadataQueue
    for (const f of failedFiles.rows) {
      try {
        await thumbnailQueue.add(`retry_thumb_${f.id}`, { mediaId: f.id });
        await metadataQueue.add(`retry_meta_${f.id}`, { mediaId: f.id });
      } catch {}
    }

    return { retriedCount: failedFiles.rows.length };
  }

  /**
   * Helper to normalize camera capture timestamps down to the second.
   */
  private static extractIsoSecond(exif: any): string | null {
    if (!exif) return null;
    const raw = exif.dateTimeOriginal || exif.DateTimeOriginal || exif.timestamp || exif.createDate || exif.CreateDate;
    if (!raw) return null;
    if (typeof raw === 'string') {
      const match = raw.match(/^(\d{4})[-:](\d{2})[-:](\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/);
      if (match) {
        const [, y, m, d, hh, mm, ss] = match;
        return `${y}-${m}-${d}T${hh}:${mm}:${ss}`;
      }
      return raw.slice(0, 19);
    }
    if (raw instanceof Date && !isNaN(raw.getTime())) {
      return raw.toISOString().slice(0, 19);
    }
    return null;
  }

  /**
   * Helper to extract normalized file base (e.g. "DSC01234" from "_DSC01234.ARW" or "DSC01234-Edit.jpg").
   */
  private static extractNormalizedBase(fileName: string): string {
    const base = path.parse(fileName).name.toLowerCase();
    return base
      .replace(/^[_\-]+/, '')
      .replace(/[-_](edit|final|web|export|proof|print|\d+px).*$/i, '')
      .trim();
  }

  /**
   * Extracts an embedded camera-file token (e.g. "dsc04595") from a normalized base.
   * Watermarked media names carry it at the end (km-20261210-114412-00114-dsc04595);
   * raw camera names carry it at the start (dsc04416_20261210_092858_e363).
   */
  private static extractCameraToken(normalizedBase: string): string | null {
    const trailing = normalizedBase.match(/([a-z]{2,4}\d{4,5})$/i);
    if (trailing) return trailing[1];
    const first = normalizedBase.match(/([a-z]{2,4}\d{4,5})(?=\D|$)/i);
    return first ? first[1] : null;
  }

  /**
   * Extracts an embedded capture timestamp from a camera filename like
   * "DSC04416_20261210_092858_e363" -> ISO "2026-12-10T09:28:58". Returns null if absent.
   */
  private static extractEmbeddedCaptureTime(fileName: string): string | null {
    const m = path.parse(fileName).name.match(/(\d{4})(\d{2})(\d{2})[_\-T](\d{2})(\d{2})(\d{2})/);
    if (!m) return null;
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : iso;
  }

  /**
   * Reconciles live staging photos with post-event edited photos uploaded to the media volume.
   */
  static async reconcileSession(sessionId: string, targetMediaFolder?: string): Promise<ReconcileResult> {
    const safeSessionId = sanitizeSessionId(sessionId);
    const safeMediaFolder = sanitizeSessionId(targetMediaFolder || safeSessionId);

    if (!safeSessionId) {
      throw new Error('Valid sessionId is required');
    }

    // 1. Fetch all staging photos in sessionId
    const stagingRes = await query(
      `SELECT id, folder_path, file_name, size_bytes, mime_type, exif_json, matched_media_id, created_at 
       FROM media_files 
       WHERE (folder_path = $1 OR folder_path LIKE $2) AND is_staged = true
       ORDER BY file_name ASC`,
      [safeSessionId, `${safeSessionId}/%`]
    );

    // 2. Fetch all media photos in targetMediaFolder
    const mediaRes = await query(
      `SELECT id, folder_path, file_name, size_bytes, mime_type, exif_json, created_at 
       FROM media_files 
       WHERE (folder_path = $1 OR folder_path LIKE $2) AND (is_staged = false OR is_staged IS NULL)
       ORDER BY file_name ASC`,
      [safeMediaFolder, `${safeMediaFolder}/%`]
    );

    const stagingPhotos = stagingRes.rows;
    const mediaPhotos = mediaRes.rows;

    // Index media photos by (IsoSecond + Model), by NormalizedBase, and by camera token
    const mediaByTimestampModel = new Map<string, any[]>();
    const mediaByNormalizedBase = new Map<string, any[]>();
    const mediaByCameraToken = new Map<string, any[]>();
    // Camera-token collisions (e.g. same DSC number reused across cameras/bursts)
    // fall back to capture-time proximity, so keep every media EXIF ts around.
    const mediaWithTs: Array<{ ts: number; file: any }> = [];

    for (const m of mediaPhotos) {
      const ts = this.extractIsoSecond(m.exif_json);
      const model = (m.exif_json?.model || '').toLowerCase().trim();
      if (ts) {
        const key = `${ts}_${model}`;
        if (!mediaByTimestampModel.has(key)) mediaByTimestampModel.set(key, []);
        mediaByTimestampModel.get(key)!.push(m);
        const tsMs = new Date(ts).getTime();
        if (!isNaN(tsMs)) mediaWithTs.push({ ts: tsMs, file: m });
      }

      const baseName = this.extractNormalizedBase(m.file_name);
      if (baseName) {
        if (!mediaByNormalizedBase.has(baseName)) mediaByNormalizedBase.set(baseName, []);
        mediaByNormalizedBase.get(baseName)!.push(m);

        const token = this.extractCameraToken(baseName);
        if (token) {
          if (!mediaByCameraToken.has(token)) mediaByCameraToken.set(token, []);
          mediaByCameraToken.get(token)!.push(m);
        }
      }
    }

    const matchedPairs: ReconcileResult['matchedPairs'] = [];
    const unmatchedStaging: ReconcileResult['unmatchedStaging'] = [];
    const updateMatchPromises: Promise<any>[] = [];

    for (const s of stagingPhotos) {
      const ts = this.extractIsoSecond(s.exif_json);
      const model = (s.exif_json?.model || '').toLowerCase().trim();
      const baseName = this.extractNormalizedBase(s.file_name);

      let matchedMediaFile: any = null;
      let matchType: 'EXACT_EXIF' | 'APPROX_EXIF' | 'FILENAME_BASE' | 'CAMERA_TOKEN' | 'FILENAME_TIME' = 'EXACT_EXIF';

      // 1. Exact EXIF Timestamp + Model Match
      if (ts) {
        const key = `${ts}_${model}`;
        const candidates = mediaByTimestampModel.get(key);
        if (candidates && candidates.length > 0) {
          // If multiple, prefer candidate with matching baseName
          matchedMediaFile = candidates.find(c => this.extractNormalizedBase(c.file_name) === baseName) || candidates[0];
          matchType = 'EXACT_EXIF';
        }
      }

      // 2. Base Filename Match (if timestamp did not match or EXIF missing)
      if (!matchedMediaFile && baseName) {
        const candidates = mediaByNormalizedBase.get(baseName);
        if (candidates && candidates.length > 0) {
          matchedMediaFile = candidates[0];
          matchType = 'FILENAME_BASE';
        }
      }

      // 3. Embedded camera token match (KM-* watermarked media names embed the
      //    original camera file ID, e.g. ...-DSC04416.jpg <-> staging DSC04416_...).
      const stagingToken = baseName ? this.extractCameraToken(baseName) : null;
      if (!matchedMediaFile && stagingToken) {
        const candidates = mediaByCameraToken.get(stagingToken);
        if (candidates && candidates.length > 0) {
          // Disambiguate collisions by closest capture time when possible
          if (candidates.length === 1) {
            matchedMediaFile = candidates[0];
          } else {
            const stagingTs = ts ? new Date(ts).getTime()
              : (() => { const e = this.extractEmbeddedCaptureTime(s.file_name); return e ? new Date(e).getTime() : NaN; })();
            const mediaTs = (c: any) => { const t = this.extractIsoSecond(c.exif_json); return t ? new Date(t).getTime() : NaN; };
            const valid = candidates.filter(c => !isNaN(mediaTs(c)) && !isNaN(stagingTs));
            if (valid.length > 0) {
              valid.sort((a, b) => Math.abs(mediaTs(a) - stagingTs) - Math.abs(mediaTs(b) - stagingTs));
              matchedMediaFile = valid[0];
            } else {
              matchedMediaFile = candidates[0];
            }
          }
          if (matchedMediaFile) matchType = 'CAMERA_TOKEN';
        }
      }

      // 4. Filename-embedded capture time proximity fallback: staging cameras often
      //    encode capture time in the filename (DSC04416_20261210_092858_...); match
      //    to the nearest media EXIF timestamp within +-10 seconds.
      if (!matchedMediaFile) {
        const embeddedIso = this.extractEmbeddedCaptureTime(s.file_name);
        if (embeddedIso) {
          const stagingMs = new Date(embeddedIso).getTime();
          const WINDOW = 10_000;
          let best: { file: any; delta: number } | null = null;
          for (const { ts: mediaMs, file } of mediaWithTs) {
            const delta = Math.abs(mediaMs - stagingMs);
            if (delta <= WINDOW && (!best || delta < best.delta)) {
              best = { file, delta };
            }
          }
          if (best) {
            matchedMediaFile = best.file;
            matchType = 'FILENAME_TIME';
          }
        }
      }

      if (matchedMediaFile) {
        matchedPairs.push({
          stagingId: s.id,
          stagingFileName: s.file_name,
          mediaId: matchedMediaFile.id,
          mediaFileName: matchedMediaFile.file_name,
          matchType,
          dateTimeOriginal: ts
        });

        if (s.matched_media_id !== matchedMediaFile.id) {
          updateMatchPromises.push(
            query(`UPDATE media_files SET matched_media_id = $1 WHERE id = $2`, [matchedMediaFile.id, s.id]).catch(() => {})
          );
        }
      } else {
        unmatchedStaging.push({
          id: s.id,
          fileName: s.file_name,
          sizeBytes: Number(s.size_bytes),
          mimeType: s.mime_type,
          dateTimeOriginal: ts,
          model: s.exif_json?.model || null,
          createdAt: s.created_at
        });
      }
    }

    // Persist matches asynchronously
    if (updateMatchPromises.length > 0) {
      Promise.all(updateMatchPromises).catch(() => {});
    }

    const stagingCount = stagingPhotos.length;
    const mediaCount = mediaPhotos.length;
    const matchedCount = matchedPairs.length;
    const matchPercentage = stagingCount > 0 ? Number(((matchedCount / stagingCount) * 100).toFixed(1)) : 0;

    return {
      sessionId: safeSessionId,
      targetMediaFolder: safeMediaFolder,
      stagingCount,
      mediaCount,
      matchedCount,
      matchPercentage,
      unmatchedStaging,
      matchedPairs
    };
  }

  /**
   * Relinks a staging session to a different media folder path,
   * atomically adopting all folder_settings (covers, description) and shared_folders links.
   */
  static async relinkFolder(sourceStagingPath: string, targetMediaPath: string) {
    const src = sanitizeSessionId(sourceStagingPath);
    const tgt = sanitizeSessionId(targetMediaPath);

    if (!src || !tgt) {
      throw new Error('Both source staging path and target media path are required');
    }

    // 1. Adopt folder_settings (covers, descriptions, etc.)
    await query(`
      INSERT INTO folder_settings (folder_path, cover_media_id, auto_cover_media_id, description, hide_staging)
      SELECT $2, cover_media_id, auto_cover_media_id, description, hide_staging
      FROM folder_settings WHERE folder_path = $1
      ON CONFLICT (folder_path) DO UPDATE SET
        cover_media_id = COALESCE(folder_settings.cover_media_id, EXCLUDED.cover_media_id),
        description = COALESCE(folder_settings.description, EXCLUDED.description),
        hide_staging = EXCLUDED.hide_staging
    `, [src, tgt]);

    // 2. Adopt / transfer active shares
    await query(`
      UPDATE shared_folders 
      SET folder_path = $2 
      WHERE folder_path = $1 OR folder_path = $3
    `, [src, tgt, `staging/${src}`]);

    // 3. Clear directory and share caches
    await invalidateFastUpCaches('Relink');

    // Covers were adopted into the target folder — clear its cached OG images
    try {
      const { OgService } = await import('../media/og.service');
      OgService.invalidateForFoldersAsync([tgt, src]);
    } catch {}

    // 4. Update Google Drive sync if active: migrate sync record from FASTUP to MEDIA and schedule cleanup
    try {
      const gdriveSyncRes = await query(
        `SELECT id, account_id FROM folder_gdrive_syncs WHERE folder_path = $1 AND source_type = 'FASTUP'`,
        [src]
      );
      if (gdriveSyncRes.rows.length > 0) {
        const syncId = gdriveSyncRes.rows[0].id;
        const accountId = gdriveSyncRes.rows[0].account_id;
        // Migrate sync record to media target
        await query(
          `UPDATE folder_gdrive_syncs 
           SET folder_path = $1, source_type = 'MEDIA'
           WHERE id = $2`,
          [tgt, syncId]
        );
        // Queue cleanup of any missing photos in Google Drive
        const { gdriveSyncQueue } = await import('../../queue/gdriveSyncQueue');
        await gdriveSyncQueue.add('reconcile-cleanup', {
          type: 'reconcile-cleanup',
          syncId,
          accountId
        });
      }
    } catch (e: any) {
      console.warn('[FastUp Reconcile] GDrive migration notice:', e.message);
    }

    return {
      success: true,
      sourceStagingPath: src,
      targetMediaPath: tgt
    };
  }

  /**
   * Manually toggles whether live staging photos for an event session
   * are hidden from gallery viewers and public shares.
   */
  static async toggleHideStaging(sessionId: string, hide: boolean) {
    const safeId = sanitizeSessionId(sessionId);
    if (!safeId) {
      throw new Error('Valid sessionId is required');
    }

    // Update folder_settings
    await query(`
      INSERT INTO folder_settings (folder_path, hide_staging)
      VALUES ($1, $2)
      ON CONFLICT (folder_path) DO UPDATE SET hide_staging = $2
    `, [safeId, hide]);

    // Update media_files flag
    const res = await query(`
      UPDATE media_files 
      SET is_hidden_staging = $2 
      WHERE (folder_path = $1 OR folder_path LIKE $3) AND is_staged = true
    `, [safeId, hide, `${safeId}/%`]);

    // Clear caches
    await invalidateFastUpCaches('Hide-staging toggle');

    return {
      sessionId: safeId,
      hidden: hide,
      affectedFiles: res.rowCount
    };
  }

  /**
   * Data-loss guard for purge: determines whether the session has staging rows
   * whose published counterpart (matched on normalized name at the same parent
   * depth) has zero rows. Only top-level sessions are checked precisely; for
   * nested sessions the guard checks the whole parent chain conservatively.
   */
  private static async checkStagingOnlySession(safeId: string): Promise<{ stagingOnly: boolean; stagingOnlyCount: number }> {
    // All staging rows for this session
    const stagedRes = await query(
      `SELECT file_name FROM media_files
       WHERE (folder_path = $1 OR folder_path LIKE $2) AND is_staged = true`,
      [safeId, `${safeId}/%`]
    );
    if (stagedRes.rows.length === 0) {
      return { stagingOnly: false, stagingOnlyCount: 0 };
    }

    // Candidate published twins: any non-staged folder_path whose normalized
    // last segment matches the normalized last segment of the session.
    const segs = safeId.split('/');
    const lastSeg = segs[segs.length - 1];
    const normLast = normalizeSessionKey(lastSeg);
    const pubRes = await query(
      `SELECT DISTINCT folder_path FROM media_files
       WHERE (is_staged = false OR is_staged IS NULL)
         AND (folder_path = $1 OR folder_path LIKE $2 OR folder_path LIKE $3)`,
      [safeId, `${safeId}/%`, `%/${lastSeg}`]
    );

    // A published twin exists if any published folder normalizes to the same
    // session key (covers "Ethno_Tari" staging vs "Ethno Tari" media).
    const sessionKey = normalizeSessionKey(safeId);
    let hasTwin = false;
    for (const row of pubRes.rows) {
      const fp = String(row.folder_path || '');
      if (normalizeSessionKey(fp) === sessionKey) {
        hasTwin = true;
        break;
      }
    }

    if (hasTwin) {
      return { stagingOnly: false, stagingOnlyCount: 0 };
    }

    // No twin folder at all → every staged row is a sole copy.
    // (Also covers the case where LIKE '%/lastSeg' matched a sibling with the
    // same leaf name but a different parent — checked via the key equality above.)
    return { stagingOnly: true, stagingOnlyCount: stagedRes.rows.length };
  }

  /**
   * Starts a purge job and returns immediately. Progress is polled via getPurgeProgress.
   * Refuses (StagingOnlySessionError) when the session has staging rows with no
   * published counterpart — purging would delete the only copies — unless opts.force.
   */
  static async startPurgeStaging(sessionId: string, opts?: { force?: boolean }) {
    const safeId = sanitizeSessionId(sessionId);
    if (!safeId) {
      throw new Error('Valid sessionId is required');
    }

    if (!opts?.force) {
      const guard = await FastUpService.checkStagingOnlySession(safeId);
      if (guard.stagingOnly) {
        throw new StagingOnlySessionError(
          `Session "${safeId}" has ${guard.stagingOnlyCount} staging file(s) with no published counterpart. ` +
          `Purging now would permanently delete the only copies. Publish and Relink the folder first, ` +
          `or retry with force to purge anyway.`,
          guard.stagingOnlyCount
        );
      }
    }

    const existing = FastUpService.purgeJobs.get(safeId);
    if (existing && existing.status === 'running') {
      return { jobId: safeId, alreadyRunning: true };
    }

    const job: PurgeJob = {
      sessionId: safeId,
      status: 'running',
      phase: 'preparing',
      total: 0,
      processed: 0,
      percent: 1,
      deletedCount: 0,
      error: null,
      startedAt: Date.now(),
      lastWatchdogKey: null,
      lastWatchdogAt: Date.now()
    };
    FastUpService.purgeJobs.set(safeId, job);

    // Run async; do not await
    FastUpService.purgeStaging(safeId).catch((err: any) => {
      job.status = 'failed';
      job.error = err?.message || 'Purge failed';
    });

    return { jobId: safeId, alreadyRunning: false };
  }

  static getPurgeProgress(sessionId: string) {
    const safeId = sanitizeSessionId(sessionId);
    if (!safeId) {
      throw new Error('Valid sessionId is required');
    }
    const job = FastUpService.purgeJobs.get(safeId);
    if (!job) {
      return null;
    }
    FastUpService.runPurgeWatchdog(safeId, job);
    const pct = job.status === 'done' ? 100 : Math.min(99, Math.max(1, Math.round(job.percent)));
    return {
      sessionId: safeId,
      status: job.status,
      phase: job.phase,
      total: job.total,
      processed: job.processed,
      percent: pct,
      deletedCount: job.deletedCount,
      error: job.error,
      elapsedMs: Date.now() - job.startedAt
    };
  }

  /**
   * Cheap stateless watchdog: if a running job shows no progress (same phase +
   * processed/percent snapshot) for PURGE_WATCHDOG_STALL_MS, or outlives
   * PURGE_WATCHDOG_MAX_MS, mark it failed so the UI stops polling forever.
   */
  private static runPurgeWatchdog(safeId: string, job: PurgeJob) {
    if (job.status !== 'running') return;
    const now = Date.now();
    const key = `${job.phase}:${job.processed}:${Math.round(job.percent * 10)}`;
    if (key !== job.lastWatchdogKey) {
      job.lastWatchdogKey = key;
      job.lastWatchdogAt = now;
      return;
    }
    const stalledFor = now - job.lastWatchdogAt;
    const totalElapsed = now - job.startedAt;
    if (stalledFor >= PURGE_WATCHDOG_STALL_MS || totalElapsed >= PURGE_WATCHDOG_MAX_MS) {
      job.status = 'failed';
      job.error = totalElapsed >= PURGE_WATCHDOG_MAX_MS && stalledFor < PURGE_WATCHDOG_STALL_MS
        ? 'Purge timed out (exceeded maximum duration)'
        : 'Purge timed out (no progress detected)';
      console.warn(`[FastUpService] Purge watchdog fired for ${safeId}: ${job.error}`);
      setTimeout(() => FastUpService.purgeJobs.delete(safeId), 30_000).unref?.();
    }
  }

  /**
   * Recursively deletes a directory tree, calling onProgress after each removed entry.
   * Equivalent to fs.rm(recursive, force) but observable.
   */
  private static async walkDelete(target: string, onProgress: () => void): Promise<void> {
    let entries;
    try {
      entries = await fs.promises.readdir(target, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) {
        await FastUpService.walkDelete(full, onProgress);
      } else {
        await fs.promises.unlink(full).catch(() => {});
        onProgress();
      }
    }));
    await fs.promises.rmdir(target).catch(() => {});
    onProgress();
  }

  /**
   * Purges the staging volume files and unlinks DB records for a completed session.
   * Runs as a tracked job with progress phases for UI polling.
   */
  static async purgeStaging(sessionId: string) {
    const safeId = sanitizeSessionId(sessionId);
    if (!safeId) {
      throw new Error('Valid sessionId is required');
    }
    const job = FastUpService.purgeJobs.get(safeId) || null;

    const sessionDir = path.join(STAGING_ROOT, safeId);

    // 1. Get all staging files belonging to this session
    const filesRes = await query(
      `SELECT id, file_name FROM media_files
       WHERE (folder_path = $1 OR folder_path LIKE $2) AND is_staged = true`,
      [safeId, `${safeId}/%`]
    );

    const deletedCount = filesRes.rows.length;
    if (job) {
      job.total = Math.max(deletedCount, 1);
      job.phase = 'thumbnails';
      job.percent = PURGE_PHASE_WEIGHTS.thumbnails[0] * 100;
    }

    // 2. Remove cached thumbnails (progress reported per file)
    const dir1080 = path.join(CACHE_ROOT, '1080p');
    const dir480 = path.join(CACHE_ROOT, '480p');
    const dirWm = path.join(CACHE_ROOT, 'watermark_previews');

    let wmFilesById = new Map<string, string[]>();
    try {
      if (fs.existsSync(dirWm)) {
        const wmFiles = await fs.promises.readdir(dirWm);
        for (const wmF of wmFiles) {
          const sepIdx = wmF.indexOf('_');
          if (sepIdx > 0) {
            const mediaId = wmF.slice(0, sepIdx);
            const list = wmFilesById.get(mediaId) || [];
            list.push(wmF);
            wmFilesById.set(mediaId, list);
          }
        }
      }
    } catch {}

    const CONCURRENCY = 20;
    let cursor = 0;
    const rows = filesRes.rows;
    const [thumbStart, thumbEnd] = PURGE_PHASE_WEIGHTS.thumbnails;
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= rows.length) return;
        const id = rows[idx].id;
        await fs.promises.unlink(path.join(dir1080, `${id}.webp`)).catch(() => {});
        await fs.promises.unlink(path.join(dir480, `${id}.webp`)).catch(() => {});
        const wmMatches = wmFilesById.get(id);
        if (wmMatches) {
          await Promise.all(wmMatches.map(wmF => fs.promises.unlink(path.join(dirWm, wmF)).catch(() => {})));
        }
        if (job) {
          job.processed = idx + 1;
          job.percent = (thumbStart + ((idx + 1) / job.total) * (thumbEnd - thumbStart)) * 100;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(rows.length, 1)) }, worker));

    // 3. Remove DB records
    if (job) {
      job.phase = 'database';
      job.percent = PURGE_PHASE_WEIGHTS.database[0] * 100;
    }
    await query(
      `DELETE FROM media_files
       WHERE (folder_path = $1 OR folder_path LIKE $2) AND is_staged = true`,
      [safeId, `${safeId}/%`]
    );

    // 4. Remove physical directory from STAGING_ROOT
    // This is the slowest part for large sessions, so walk it per-entry for real progress
    if (job) {
      job.phase = 'directory';
      job.percent = PURGE_PHASE_WEIGHTS.directory[0] * 100;
    }
    if (fs.existsSync(sessionDir)) {
      let dirTotal = 0;
      try {
        const dirHandle = await fs.promises.opendir(sessionDir);
        while (true) {
          const e = await dirHandle.read();
          if (e === null) break;
          dirTotal++;
        }
        await dirHandle.close();
      } catch {}
      if (job && dirTotal > 0) {
        const [dirStart, dirEnd] = PURGE_PHASE_WEIGHTS.directory;
        job.total = Math.max(dirTotal, 1);
        job.processed = 0;
        let dirDone = 0;
        await FastUpService.walkDelete(sessionDir, async () => {
          dirDone++;
          job.processed = dirDone;
          job.percent = (dirStart + (dirDone / job.total) * (dirEnd - dirStart)) * 100;
        });
      } else {
        await fs.promises.rm(sessionDir, { recursive: true, force: true });
      }
    }

    // 5. Invalidate caches
    if (job) {
      job.phase = 'caches';
      job.percent = PURGE_PHASE_WEIGHTS.caches[0] * 100;
    }
    await invalidateFastUpCaches(`Purge ${safeId}`);

    if (job) {
      job.processed = job.total;
      job.status = 'done';
      job.phase = 'complete';
      job.percent = 100;
      job.deletedCount = deletedCount;
      // Clean up job entry after a grace period so clients can read the final state
      setTimeout(() => FastUpService.purgeJobs.delete(safeId), 30_000).unref?.();
    }

    return {
      deletedCount,
      sessionId: safeId
    };
  }

  /**
   * §2.6 Orphaned-cache sweep: deletes files in the thumbnail/preview cache
   * dirs whose `${mediaId}.webp` base has no matching media_files.id (purges
   * interrupted between the cache-unlink phase and the row DELETE orphan them;
   * watermark previews use the `{mediaId}_*.webp` naming convention).
   * Returns per-directory counts of deleted and kept files.
   */
  static async sweepOrphanedCache(opts?: { dryRun?: boolean }): Promise<{
    dryRun: boolean;
    dirs: Array<{ dir: string; orphans: number; scanned: number; error?: string }>;
    totalOrphans: number;
  }> {
    const dryRun = opts?.dryRun === true;
    const dirs = ['1080p', '480p', 'watermark_previews'];
    const results: Array<{ dir: string; orphans: number; scanned: number; error?: string }> = [];
    let totalOrphans = 0;

    for (const dirName of dirs) {
      const dirPath = path.join(CACHE_ROOT, dirName);
      const entry: { dir: string; orphans: number; scanned: number; error?: string } = {
        dir: dirName, orphans: 0, scanned: 0
      };
      try {
        if (!fs.existsSync(dirPath)) {
          results.push(entry);
          continue;
        }
        // Batched id existence checks: collect candidate ids, then check them in chunks.
        const candidates = new Set<string>();
        const files = await fs.promises.readdir(dirPath);
        entry.scanned = files.length;
        for (const f of files) {
          let mediaId: string | null = null;
          if (dirName === 'watermark_previews') {
            const sepIdx = f.indexOf('_');
            if (sepIdx > 0 && f.toLowerCase().endsWith('.webp')) mediaId = f.slice(0, sepIdx);
          } else {
            if (f.toLowerCase().endsWith('.webp')) mediaId = f.slice(0, -'.webp'.length);
          }
          if (mediaId && /^[0-9]+$/.test(mediaId)) candidates.add(mediaId);
        }

        const ids = Array.from(candidates);
        const existing = new Set<string>();
        const CHUNK = 10_000;
        for (let i = 0; i < ids.length; i += CHUNK) {
          const chunk = ids.slice(i, i + CHUNK);
          const res = await query(`SELECT id FROM media_files WHERE id = ANY($1::bigint[])`, [chunk]);
          for (const row of res.rows) existing.add(String(row.id));
        }

        for (const f of files) {
          let mediaId: string | null = null;
          if (dirName === 'watermark_previews') {
            const sepIdx = f.indexOf('_');
            if (sepIdx > 0 && f.toLowerCase().endsWith('.webp')) mediaId = f.slice(0, sepIdx);
          } else {
            if (f.toLowerCase().endsWith('.webp')) mediaId = f.slice(0, -'.webp'.length);
          }
          if (!mediaId || !/^[0-9]+$/.test(mediaId)) continue; // skip non-conforming names
          if (existing.has(mediaId)) continue;
          entry.orphans++;
          if (!dryRun) {
            await fs.promises.unlink(path.join(dirPath, f)).catch(() => {});
          }
        }
        totalOrphans += entry.orphans;
      } catch (err: any) {
        entry.error = err?.message || String(err);
      }
      results.push(entry);
    }

    console.log(`[FastUpService] Orphan cache sweep${dryRun ? ' (dry-run)' : ''}: ${totalOrphans} orphan(s) across ${dirs.length} dirs`);
    return { dryRun, dirs: results, totalOrphans };
  }
}
