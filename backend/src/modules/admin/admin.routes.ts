import bcrypt from 'bcryptjs';
import { getAppUrl } from '../../utils/appUrl';
import { requireAuth } from '../../utils/auth';
import { FastifyInstance } from 'fastify';
import { redis, deleteKeysByPattern } from '../../config/redis';
import { ScannerService } from '../scanner/scanner.service';
import { queues as allQueues } from '../../queue';
import { mlQueue } from '../../queue/mlQueue';
import { mediaQueue } from '../../queue/mediaQueue';
import { faceDetectionQueue } from '../../queue/faceDetectionQueue';
import { facialRecognitionQueue } from '../../queue/facialRecognitionQueue';
import { smartSearchQueue } from '../../queue/smartSearchQueue';
import { faceThumbnailQueue } from '../../queue/faceThumbnailQueue';
import { thumbnailQueue } from '../../queue/thumbnailQueue';
import { videoQueue } from '../../queue/videoQueue';
import { query } from '../../config/db';
import { ClusterService } from '../ml/cluster.service';
import { logger } from '../../utils/logger';
import { normalizeReferrer, SPAM_DOMAINS, SPAM_SUBSTRINGS } from '../../utils/referrer';
import { AnalyticsService } from '../analytics/analytics.service';
import { isShareLockdownActive, setShareLockdown } from '../../utils/lockdown.js';
import { lookupIp, getGeoIpStatus, checkAndUpdateGeoIp, clearStaleGeoCache } from '../../utils/geoIp';
import { CacheTrackerService } from '../media/cacheTracker.service';
import path from 'path';
import fs from 'fs';

async function enrichIPs(rows: any[]): Promise<any[]> {
  return Promise.all(
    rows.map(async (r) => {
      const geo = await lookupIp(r.ip);
      const visits = r.visits ? parseInt(r.visits, 10) || 0 : 0;
      return {
        ip: r.ip,
        visits,
        city: geo.city,
        country: geo.country,
        countryCode: geo.countryCode,
        isp: geo.isp
      };
    })
  );
}

const CACHE_ROOT = path.resolve(process.env.CACHE_ROOT || path.resolve(process.cwd(), '../volumes/cache_rw'));

// Cache sizes are tracked in real-time in Redis/DB via CacheTrackerService
// rather than doing slow recursive filesystem walks on every HTTP request.
async function getCacheStats() {
  return CacheTrackerService.getCacheStats();
}

function logAudit(level: string, message: string, userId?: string, ipAddress?: string) {
  logger.info(message, { userId, ipAddress });
  try {
    query(
      `INSERT INTO system_logs (level, message, user_id, ip_address) VALUES ($1, $2, $3, $4)`,
      [level, message, userId || null, ipAddress || null]
    ).catch(() => {});
  } catch {}
}

// C-2 Fix: Distributed lock for destructive admin operations.
// Prevents concurrent reset calls (double-click, two admin tabs) from corrupting state.
const ADMIN_RESET_LOCK_KEY = 'admin:reset_lock';
const ADMIN_RESET_LOCK_TTL = 120; // seconds
async function acquireResetLock(reply: any): Promise<boolean> {
  const acquired = await redis.set(ADMIN_RESET_LOCK_KEY, '1', 'EX', ADMIN_RESET_LOCK_TTL, 'NX');
  if (!acquired) {
    reply.status(409).send({ error: 'Another reset operation is already in progress. Please wait and try again.' });
    return false;
  }
  return true;
}
async function releaseResetLock(): Promise<void> {
  await redis.del(ADMIN_RESET_LOCK_KEY);
}

// H-5 Fix: Helper to paginate full-table queries and enqueue jobs in batches.
// Prevents loading the entire media_files table into Node.js heap (OOM risk at scale).
async function enqueuePaginated(
  whereClause: string,
  params: any[],
  enqueue: (row: any) => Promise<void>,
  batchSize = 500
): Promise<void> {
  let offset = 0;
  while (true) {
    const res = await query(
      `SELECT id, folder_path, file_name, mime_type FROM media_files ${whereClause} ORDER BY id LIMIT ${batchSize} OFFSET ${offset}`,
      params
    );
    if (res.rows.length === 0) break;
    for (const row of res.rows) {
      await enqueue(row);
    }
    offset += batchSize;
    if (res.rows.length < batchSize) break;
  }
}

export async function adminRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', requireAuth);
  
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.user?.role !== 'admin' && request.user?.role !== 'super_admin') {
      return reply.status(403).send({ error: 'Admin access required' });
    }
  });

  async function verifyAdminPassword(request: any, reply: any) {
    const adminPassword = request.headers['x-admin-password'];
    if (!adminPassword || typeof adminPassword !== 'string') {
      reply.status(401).send({ error: 'Admin password is required to perform this action' });
      return false;
    }
    const adminId = request.user?.id;
    const adminRes = await query('SELECT password_hash FROM users WHERE id = $1', [adminId]);
    if (adminRes.rows.length === 0) {
      reply.status(401).send({ error: 'Admin user not found' });
      return false;
    }
    const isValid = await bcrypt.compare(adminPassword, adminRes.rows[0].password_hash);
    if (!isValid) {
      reply.status(401).send({ error: 'Incorrect admin password' });
      return false;
    }
    return true;
  }

  // Users Management
  fastify.get('/api/admin/users', async (request, reply) => {
    const { rows } = await query(`
      SELECT u.id, u.email, u.name, u.role, u.created_at, 
             COALESCE(json_agg(ufa.folder_path) FILTER (WHERE ufa.folder_path IS NOT NULL), '[]') as folders
      FROM users u
      LEFT JOIN user_folder_access ufa ON u.id = ufa.user_id
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `);
    return reply.send({ users: rows });
  });

  fastify.post('/api/admin/users', async (request, reply) => {
    if (!(await verifyAdminPassword(request, reply))) return;
    const { email, password, name, role, folders } = request.body as any;
    if (!email || !password || !role) return reply.status(400).send({ error: 'Missing fields' });
    
    const passwordHash = await bcrypt.hash(password, 10);
    try {
      const { rows } = await query(
        'INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
        [email, name || 'Unknown', passwordHash, role]
      );
      const userId = rows[0].id;
      
      if (role !== 'admin' && role !== 'super_admin' && Array.isArray(folders)) {
        for (const f of folders) {
          await query('INSERT INTO user_folder_access (user_id, folder_path) VALUES ($1, $2)', [userId, f]);
        }
      }
      return reply.send({ success: true, userId });
    } catch (e: any) {
      if (e.code === '23505') return reply.status(400).send({ error: 'Email already exists' });
      throw e;
    }
  });

  fastify.put('/api/admin/users/:id', async (request, reply) => {
    if (!(await verifyAdminPassword(request, reply))) return;
    const { id } = request.params as any;
    const { email, name, role, password, folders } = request.body as any;
    
    // Safety check: don't demote the last admin
    if (role !== 'admin' && role !== 'super_admin') {
      const userRes = await query('SELECT role FROM users WHERE id = $1', [id]);
      if (userRes.rows.length > 0 && ['admin', 'super_admin'].includes(userRes.rows[0].role)) {
        const adminCountRes = await query("SELECT COUNT(*) FROM users WHERE role IN ('admin', 'super_admin')");
        if (parseInt(adminCountRes.rows[0].count, 10) <= 1) {
          return reply.status(400).send({ error: 'Cannot demote the only remaining admin account.' });
        }
      }
    }
    
    let updateQuery = 'UPDATE users SET email = $1, name = $2, role = $3';
    let params: any[] = [email, name, role];
    
    if (password) {
      const hash = await bcrypt.hash(password, 10);
      updateQuery += ', password_hash = $4';
      params.push(hash);
      params.push(id);
      updateQuery += ' WHERE id = $5';
    } else {
      params.push(id);
      updateQuery += ' WHERE id = $4';
    }
    
    await query(updateQuery, params);
    
    if (role !== 'admin' && role !== 'super_admin') {
      await query('DELETE FROM user_folder_access WHERE user_id = $1', [id]);
      if (Array.isArray(folders)) {
        for (const f of folders) {
          await query('INSERT INTO user_folder_access (user_id, folder_path) VALUES ($1, $2)', [id, f]);
        }
      }
    }
    
    return reply.send({ success: true });
  });

  fastify.delete('/api/admin/users/:id', async (request, reply) => {
    if (!(await verifyAdminPassword(request, reply))) return;
    const { id } = request.params as any;
    const currentAdminId = (request.user as any)?.id;

    // Safety check 1: Don't allow deleting your own account
    if (currentAdminId && currentAdminId === id) {
      return reply.status(400).send({ error: 'You cannot delete your own account.' });
    }
    
    // Safety check 2: Don't delete the last admin
    const userRes = await query('SELECT role FROM users WHERE id = $1', [id]);
    if (userRes.rows.length === 0) {
      return reply.status(404).send({ error: 'User not found' });
    }
    
    if (['admin', 'super_admin'].includes(userRes.rows[0].role)) {
      const adminCountRes = await query("SELECT COUNT(*) FROM users WHERE role IN ('admin', 'super_admin')");
      if (parseInt(adminCountRes.rows[0].count, 10) <= 1) {
        return reply.status(400).send({ error: 'Cannot delete the only remaining admin account.' });
      }
    }

    // Safety check 3: Reassign any share links created by this user to the acting admin
    if (currentAdminId) {
      await query('UPDATE shared_folders SET created_by = $1 WHERE created_by = $2', [currentAdminId, id]);
    }
    
    await query('DELETE FROM users WHERE id = $1', [id]);
    return reply.send({ success: true });
  });

  fastify.get('/api/admin/settings', async (request, reply) => {
    const { rows } = await query('SELECT key, value FROM admin_settings');
    const settings: any = {
      scanInterval: 3600000,
      scanSchedule: { type: 'off' },
      mlConfidenceThreshold: 0.75,
      mlClusterStrictness: 0.35,
      throttleAuthGlobal: 0,
      throttlePublicGlobal: 0,
      throttleAuth: 0,
      throttlePublic: 0,
      authMaxLoginTries: 5,
      authTimeoutMinutes: 15,
      authDoubleTimeout: true,
      watermarkText: 'hellomyphotos',
      watermarkOpacity: 0.5,
      watermarkPosition: 'center',
      watermarkEnforceGlobal: false,
      watermarkGlobalTemplateId: null,
      defaultViewMode: 'small-fit',
      defaultSortMode: 'oldest',
      defaultFolderViewMode: 'small-grid',
      defaultShareViewMode: 'small-fit',
      defaultShareSortMode: 'oldest',
      defaultShareFolderViewMode: 'small-grid',
      analyticsFilterBots: false,
      analyticsFilterSpam: false
    };
    
    for (const r of rows) {
      if (r.key === 'scan_interval') settings.scanInterval = r.value;
      if (r.key === 'scan_schedule') settings.scanSchedule = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
      if (r.key === 'ml_confidence') settings.mlConfidenceThreshold = r.value;
      if (r.key === 'ml_cluster_strictness') settings.mlClusterStrictness = r.value;
      if (r.key === 'throttle_auth_global') settings.throttleAuthGlobal = r.value;
      if (r.key === 'throttle_public_global') settings.throttlePublicGlobal = r.value;
      if (r.key === 'throttle_auth') settings.throttleAuth = r.value;
      if (r.key === 'throttle_public') settings.throttlePublic = r.value;
      if (r.key === 'rate_limit_api') settings.rateLimitApi = r.value;
      if (r.key === 'auth_max_login_tries') settings.authMaxLoginTries = r.value;
      if (r.key === 'auth_timeout_minutes') settings.authTimeoutMinutes = r.value;
      if (r.key === 'auth_double_timeout') settings.authDoubleTimeout = typeof r.value === 'string' ? r.value === 'true' : r.value;
      if (r.key === 'watermark_text') settings.watermarkText = r.value;
      if (r.key === 'watermark_opacity') settings.watermarkOpacity = r.value;
      if (r.key === 'watermark_position') settings.watermarkPosition = r.value;
      if (r.key === 'watermark_enforce_global') settings.watermarkEnforceGlobal = r.value;
      if (r.key === 'watermark_global_template_id') settings.watermarkGlobalTemplateId = r.value;
      if (r.key === 'default_view_mode') settings.defaultViewMode = r.value;
      if (r.key === 'default_sort_mode') settings.defaultSortMode = r.value;
      if (r.key === 'default_folder_view_mode') settings.defaultFolderViewMode = r.value;
      if (r.key === 'default_share_view_mode') settings.defaultShareViewMode = r.value;
      if (r.key === 'default_share_sort_mode') settings.defaultShareSortMode = r.value;
      if (r.key === 'default_share_folder_view_mode') settings.defaultShareFolderViewMode = r.value;
      if (r.key === 'analytics_filter_bots') settings.analyticsFilterBots = typeof r.value === 'string' ? r.value === 'true' : r.value;
      if (r.key === 'analytics_filter_spam') settings.analyticsFilterSpam = typeof r.value === 'string' ? r.value === 'true' : r.value;
    }
    
    return reply.send(settings);
  });

  fastify.put('/api/admin/settings', async (request, reply) => {
    const { scanInterval, scanSchedule, mlConfidenceThreshold, mlClusterStrictness, throttleAuthGlobal, throttlePublicGlobal, throttleAuth, throttlePublic, rateLimitApi, authMaxLoginTries, authTimeoutMinutes, authDoubleTimeout, watermarkText, watermarkOpacity, watermarkPosition, watermarkEnforceGlobal, watermarkGlobalTemplateId, defaultViewMode, defaultSortMode, defaultFolderViewMode, defaultShareViewMode, defaultShareSortMode, defaultShareFolderViewMode, analyticsFilterBots, analyticsFilterSpam } = request.body as any;
    
    const updates = [];
    if (scanInterval !== undefined) updates.push({ k: 'scan_interval', v: scanInterval });
    if (scanSchedule !== undefined) updates.push({ k: 'scan_schedule', v: scanSchedule });
    if (mlConfidenceThreshold !== undefined) updates.push({ k: 'ml_confidence', v: mlConfidenceThreshold });
    if (mlClusterStrictness !== undefined) updates.push({ k: 'ml_cluster_strictness', v: mlClusterStrictness });
    if (throttleAuthGlobal !== undefined) updates.push({ k: 'throttle_auth_global', v: throttleAuthGlobal });
    if (throttlePublicGlobal !== undefined) updates.push({ k: 'throttle_public_global', v: throttlePublicGlobal });
    if (throttleAuth !== undefined) updates.push({ k: 'throttle_auth', v: throttleAuth });
    if (throttlePublic !== undefined) updates.push({ k: 'throttle_public', v: throttlePublic });
    if (rateLimitApi !== undefined) updates.push({ k: 'rate_limit_api', v: rateLimitApi });
    if (authMaxLoginTries !== undefined) updates.push({ k: 'auth_max_login_tries', v: authMaxLoginTries });
    if (authTimeoutMinutes !== undefined) updates.push({ k: 'auth_timeout_minutes', v: authTimeoutMinutes });
    if (authDoubleTimeout !== undefined) updates.push({ k: 'auth_double_timeout', v: authDoubleTimeout });
    if (watermarkText !== undefined) updates.push({ k: 'watermark_text', v: watermarkText });
    if (watermarkOpacity !== undefined) updates.push({ k: 'watermark_opacity', v: watermarkOpacity });
    if (watermarkPosition !== undefined) updates.push({ k: 'watermark_position', v: watermarkPosition });
    if (watermarkEnforceGlobal !== undefined) updates.push({ k: 'watermark_enforce_global', v: watermarkEnforceGlobal });
    if (watermarkGlobalTemplateId !== undefined) updates.push({ k: 'watermark_global_template_id', v: watermarkGlobalTemplateId });
    if (defaultViewMode !== undefined) updates.push({ k: 'default_view_mode', v: defaultViewMode });
    if (defaultSortMode !== undefined) updates.push({ k: 'default_sort_mode', v: defaultSortMode });
    if (defaultFolderViewMode !== undefined) updates.push({ k: 'default_folder_view_mode', v: defaultFolderViewMode });
    if (defaultShareViewMode !== undefined) updates.push({ k: 'default_share_view_mode', v: defaultShareViewMode });
    if (defaultShareSortMode !== undefined) updates.push({ k: 'default_share_sort_mode', v: defaultShareSortMode });
    if (defaultShareFolderViewMode !== undefined) updates.push({ k: 'default_share_folder_view_mode', v: defaultShareFolderViewMode });
    if (analyticsFilterBots !== undefined) updates.push({ k: 'analytics_filter_bots', v: analyticsFilterBots });
    if (analyticsFilterSpam !== undefined) updates.push({ k: 'analytics_filter_spam', v: analyticsFilterSpam });
    
    for (const u of updates) {
      await query(
        'INSERT INTO admin_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()',
        [u.k, JSON.stringify(u.v)]
      );
    }
    
    logAudit('info', 'Settings updated', (request as any).user?.id, request.ip);
    return reply.send({ success: true });
  });

  fastify.post('/api/admin/rescan', async (request, reply) => {
    // M-4 Fix: Rate-limit rescan to prevent spamming I/O and queue flooding.
    const cooldownKey = 'admin:rescan_cooldown';
    const onCooldown = await redis.exists(cooldownKey);
    if (onCooldown) {
      return reply.status(429).send({ error: 'Rescan was triggered recently. Please wait before triggering again.' });
    }
    await redis.set(cooldownKey, '1', 'EX', 10); // 10-second cooldown
    // Run it asynchronously in the background so we don't block the HTTP request
    ScannerService.scanAllDirectories('').catch(console.error);
    const uid = (request as any).user?.id;
    logAudit('info', 'Full rescan triggered', uid, request.ip);
    return reply.send({ success: true, message: 'Rescan initiated in the background' });
  });

  fastify.post('/api/admin/rescan-faces', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      // 1. Wipe out existing face embeddings and people
      await query(`TRUNCATE TABLE face_embeddings CASCADE`);
      await query(`TRUNCATE TABLE people CASCADE`);
      try {
        await deleteKeysByPattern('faces:list:*');
      } catch {}

      // 2. Clear orphaned face thumbnail cache on disk
      const cacheRoot = path.resolve(process.env.CACHE_ROOT || path.resolve(process.cwd(), '../volumes/cache_rw'));
      await fs.promises.rm(path.join(cacheRoot, 'faces'), { recursive: true, force: true });
      await fs.promises.mkdir(path.join(cacheRoot, 'faces'), { recursive: true });
      await CacheTrackerService.recordDirWiped('faces');

      // 3. Clean stale face thumbnail queue jobs
      await faceThumbnailQueue.clean(0, 10000, 'completed');
      await faceThumbnailQueue.clean(0, 10000, 'failed');

      // 4. Queue every image file for face detection again (paginated to avoid OOM)
      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'image/%'`, [], async (row) => {
        const fullPath = path.resolve(mediaRoot, row.folder_path, row.file_name);
        await faceDetectionQueue.add('detect-faces', { mediaId: row.id, fullPath, mimeType: row.mime_type });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Face data reset, thumbnails cleared, re-detection initiated!' });
  });

  fastify.post('/api/admin/rescan-exif', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      // Queue every image file for EXIF reprocessing (paginated to avoid OOM)
      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'image/%'`, [], async (row) => {
        await mediaQueue.add('process-media', {
          mediaId: row.id,
          fullPath: path.resolve(mediaRoot, row.folder_path, row.file_name),
          mimeType: row.mime_type
        });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'EXIF extraction initiated in the background' });
  });

  fastify.post('/api/admin/reset-index', async (request, reply) => {
    // C-2 Fix: Acquire distributed lock to prevent concurrent destructive operations.
    if (!(await acquireResetLock(reply))) return;
    try {
      // M-3 Fix: All truncates in one atomic PostgreSQL statement.
      // Using query() (not pool.connect()) so ensureSchema() runs first and all tables exist.
      // NOTE: 'folders' table does NOT exist — the real tables are folder_settings and shared_folders.
      // shared_folders has FKs to media_files and people, so it must be included or CASCADE handles it.
      await query(`
        TRUNCATE TABLE 
          smart_search_embeddings,
          face_embeddings,
          media_analytics,
          shared_folders,
          folder_settings,
          media_files
        RESTART IDENTITY CASCADE
      `);
      // people uses UUID PKs (no sequences), but TRUNCATE is physically faster
      await query(`TRUNCATE TABLE people CASCADE`);

      // Clear Redis analytics cache so the cron job doesn't try to flush stats for wiped media files (which causes a foreign key error)
      await deleteKeysByPattern('analytics:*');

      const cacheRoot = path.resolve(process.env.CACHE_ROOT || path.resolve(process.cwd(), '../volumes/cache_rw'));
      // M-5 Fix: Use async fs.promises.rm to avoid blocking the event loop on large cache dirs.
      await fs.promises.rm(path.join(cacheRoot, '1080p'), { recursive: true, force: true });
      await fs.promises.rm(path.join(cacheRoot, '480p'), { recursive: true, force: true });
      // Also clear the faces/ thumbnail cache — the dashboard reads completed count from disk files,
      // so this must be wiped alongside the DB to avoid showing stale face thumbnail counts.
      await fs.promises.rm(path.join(cacheRoot, 'faces'), { recursive: true, force: true });
      await fs.promises.mkdir(path.join(cacheRoot, '1080p'), { recursive: true });
      await fs.promises.mkdir(path.join(cacheRoot, '480p'), { recursive: true });
      await fs.promises.mkdir(path.join(cacheRoot, 'faces'), { recursive: true });
      await CacheTrackerService.recordDirWiped('1080p');
      await CacheTrackerService.recordDirWiped('480p');
      await CacheTrackerService.recordDirWiped('faces');


      for (const q of Object.values(allQueues)) {
        await q.pause();
        await q.drain(true);
        await q.clean(0, 10000, 'completed');
        await q.clean(0, 10000, 'failed');
        await q.clean(0, 10000, 'active');
        await q.clean(0, 10000, 'wait');
        await q.clean(0, 10000, 'delayed');
        await q.resume();
      }

      ScannerService.scanAllDirectories('').catch(console.error);
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Index wiped and rescan initiated in the background' });
  });


  fastify.post('/api/admin/reset-smart-search', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      await query(`TRUNCATE TABLE smart_search_embeddings`);
      await query(`UPDATE media_files SET clip_embedding = NULL`);

      await allQueues['smart-search'].clean(0, 10000, 'completed');
      await allQueues['smart-search'].clean(0, 10000, 'failed');

      // H-5 Fix: Paginated enqueue to avoid OOM
      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'image/%' OR mime_type LIKE 'video/%'`, [], async (row) => {
        const fullPath = path.resolve(mediaRoot, row.folder_path, row.file_name);
        await smartSearchQueue.add('generate-smart-search', { mediaId: row.id, fullPath, mimeType: row.mime_type });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Smart search reset initiated in the background' });
  });

  fastify.post('/api/admin/reset-exif', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      await query(`UPDATE media_files SET exif_json = NULL`);

      await allQueues['metadata'].clean(0, 10000, 'completed');
      await allQueues['metadata'].clean(0, 10000, 'failed');

      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'image/%'`, [], async (row) => {
        await mediaQueue.add('process-media', {
          mediaId: row.id,
          fullPath: path.resolve(mediaRoot, row.folder_path, row.file_name),
          mimeType: row.mime_type,
          skipCascade: true
        });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'EXIF reset initiated in the background' });
  });

  fastify.post('/api/admin/reset-thumbnails', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      await query(`UPDATE media_files SET blurhash = NULL, has_1080p = false, has_thumbnail = false WHERE mime_type LIKE 'image/%'`);

      await allQueues['thumbnail'].clean(0, 10000, 'completed');
      await allQueues['thumbnail'].clean(0, 10000, 'failed');

      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'image/%'`, [], async (row) => {
        await thumbnailQueue.add('generate-thumbnail', {
          mediaId: row.id,
          fullPath: path.resolve(mediaRoot, row.folder_path, row.file_name),
          mimeType: row.mime_type,
          skipCascade: true
        });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Image thumbnail reset initiated in the background' });
  });

  fastify.post('/api/admin/reset-videos', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      await query(`UPDATE media_files SET blurhash = NULL, has_1080p = false, has_thumbnail = false WHERE mime_type LIKE 'video/%'`);

      await allQueues['video'].clean(0, 10000, 'completed');
      await allQueues['video'].clean(0, 10000, 'failed');

      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'video/%'`, [], async (row) => {
        await videoQueue.add('generate-video-proxy', {
          mediaId: row.id,
          fullPath: path.resolve(mediaRoot, row.folder_path, row.file_name),
          mimeType: row.mime_type,
          skipCascade: true
        });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Video reset initiated in the background' });
  });

  fastify.post('/api/admin/reset-faces', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      await query(`TRUNCATE TABLE face_embeddings CASCADE`);
      await query(`TRUNCATE TABLE people CASCADE`);

      await allQueues['face-detection'].clean(0, 10000, 'completed');
      await allQueues['face-detection'].clean(0, 10000, 'failed');
      await allQueues['facial-recognition'].clean(0, 10000, 'completed');
      await allQueues['facial-recognition'].clean(0, 10000, 'failed');
      await allQueues['face-thumbnail'].clean(0, 10000, 'completed');
      await allQueues['face-thumbnail'].clean(0, 10000, 'failed');

      // H-5 Fix: Paginated enqueue
      const mediaRoot = process.env.MEDIA_ROOT || path.resolve(process.cwd(), '../volumes/media_ro');
      await enqueuePaginated(`WHERE mime_type LIKE 'image/%'`, [], async (row) => {
        const fullPath = path.resolve(mediaRoot, row.folder_path, row.file_name);
        await faceDetectionQueue.add('detect-faces', { mediaId: row.id, fullPath, mimeType: row.mime_type });
      });
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Face reset initiated in the background' });
  });

  fastify.post('/api/admin/recluster-reset', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      await query(`UPDATE face_embeddings SET person_id = NULL WHERE person_id IS NOT NULL`);
      await query(`TRUNCATE TABLE people CASCADE`);
      ClusterService.reclusterFaces().catch(console.error);
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Cluster reset initiated in the background' });
  });

  fastify.post('/api/admin/recluster-faces', async (request, reply) => {
    try {
      await ClusterService.reclusterFaces();
      return reply.send({ success: true, message: 'Faces reclustered successfully' });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.post('/api/admin/clear-face-thumbnails', async (request, reply) => {
    if (!(await acquireResetLock(reply))) return;
    try {
      const cacheRoot = path.resolve(process.env.CACHE_ROOT || path.resolve(process.cwd(), '../volumes/cache_rw'));
      // M-5 Fix: async rm
      await fs.promises.rm(path.join(cacheRoot, 'faces'), { recursive: true, force: true });
      await fs.promises.mkdir(path.join(cacheRoot, 'faces'), { recursive: true });
      await CacheTrackerService.recordDirWiped('faces');

      await faceThumbnailQueue.clean(0, 10000, 'completed');
      await faceThumbnailQueue.clean(0, 10000, 'failed');

      const result = await query(`SELECT DISTINCT media_id FROM face_embeddings`);
      for (const row of result.rows) {
        await faceThumbnailQueue.add('generate-face-thumbnails', { mediaId: row.media_id });
      }
    } finally {
      await releaseResetLock();
    }
    return reply.send({ success: true, message: 'Face thumbnail cache cleared and regeneration queued' });
  });

  fastify.get('/api/admin/logs', async (request, reply) => {
    const { archive, lines } = request.query as any;
    try {
      let content: string;
      if (archive) {
        content = await logger.readArchive(archive);
      } else {
        content = await logger.readLatest(parseInt(lines || '500', 10));
      }
      const archives = await logger.listArchives();
      const parsed = content.split('\n').filter(Boolean).reverse();
      return reply.send({ logs: parsed, archives });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.post('/api/admin/cache/sync', async (request, reply) => {
    try {
      const stats = await CacheTrackerService.syncFromDisk();
      return reply.send({ success: true, ...stats });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  // GeoIP database status
  fastify.get('/api/admin/geoip/status', async (request, reply) => {
    return reply.send(getGeoIpStatus());
  });

  // Manually trigger GeoIP database update/download and clear stale cache
  fastify.post('/api/admin/geoip/update', async (request, reply) => {
    try {
      const updated = await checkAndUpdateGeoIp(true);
      await clearStaleGeoCache();
      return reply.send({
        success: true,
        updated,
        status: getGeoIpStatus()
      });
    } catch (err: any) {
      return reply.status(500).send({ error: err?.message || 'GeoIP update failed' });
    }
  });

  fastify.get('/api/admin/analytics', async (request, reply) => {
    try {
      // Scope: 'all' (global) or 'shares' (shared links only)
      const { scope, refresh, nocache } = (request.query || {}) as any;
      const shareOnly = scope === 'shares';

      // Analytics filtering preferences (bot traffic / referrer spam)
      const prefRes = await query(`SELECT key, value FROM admin_settings WHERE key IN ('analytics_filter_bots', 'analytics_filter_spam')`);
      const pref = (key: string, def: boolean) => {
        const row = prefRes.rows.find((r: any) => r.key === key);
        if (!row) return def;
        return typeof row.value === 'string' ? row.value === 'true' : !!row.value;
      };
      const filterBots = pref('analytics_filter_bots', false);
      const filterSpam = pref('analytics_filter_spam', false);

      const cacheKey = `admin:analytics:summary:${scope || 'all'}:${filterBots ? 1 : 0}:${filterSpam ? 1 : 0}`;
      if (!refresh && !nocache) {
        try {
          const cached = await redis.get(cacheKey);
          if (cached) {
            const data = JSON.parse(cached);
            const liveCache = await CacheTrackerService.getCacheStats();
            if (data.stats?.cache) {
              data.stats.cache.size = liveCache.size;
            }
            data.cacheBreakdown = liveCache.breakdown;
            return reply.send(data);
          }
        } catch (err) {
          // Redis fallback
        }
      }

      await AnalyticsService.flushToPostgres();
      const photosStats = await query(`SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size FROM media_files WHERE mime_type LIKE 'image/%'`);
      const videosStats = await query(`SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size FROM media_files WHERE mime_type LIKE 'video/%'`);

      const mediaScope = shareOnly ? ' AND share_token IS NOT NULL' : '';
      const mediaWhere = shareOnly ? ' WHERE share_token IS NOT NULL' : '';

      const visitsStats = await query(`SELECT COUNT(*) as count FROM media_analytics${mediaWhere}`);

      // Build a reusable WHERE clause for visitor-based queries
      const visitConds: string[] = [];
      const visitParams: any[] = [];
      const P = (v: any) => { visitParams.push(v); return `$${visitParams.length}`; };
      if (filterBots) visitConds.push(`device_type <> ${P('bot')}`);
      if (shareOnly) visitConds.push(`share_token IS NOT NULL`);
      if (filterSpam) {
        const spamConds: string[] = [];
        for (const d of SPAM_DOMAINS) spamConds.push(`referrer ILIKE ${P('%' + d + '%')}`);
        for (const s of SPAM_SUBSTRINGS) spamConds.push(`referrer ILIKE ${P('%' + s + '%')}`);
        visitConds.push(`(referrer IS NULL OR NOT (${spamConds.join(' OR ')}))`);
      }
      const visitWhere = visitConds.length > 0 ? `WHERE ${visitConds.join(' AND ')}` : '';

      const downloadsFileWhere = `${visitWhere}${visitWhere ? ' AND' : ' WHERE'} a.action_type = 'download'`;
      const downloadsFolderWhere = `${visitWhere}${visitWhere ? ' AND' : ' WHERE'} action_type = 'download_folder'`;
      const downloadsByDayWhere = `${visitWhere}${visitWhere ? ' AND' : ' WHERE'} action_type = 'download' AND created_at > NOW() - INTERVAL '30 days'`;

      const [
        visitorStats,
        osStats,
        browserStats,
        deviceStats,
        timeline,
        topIPs,
        peakHours,
        rawReferrers,
        dbSizeRes,
        bandwidthTotal,
        bandwidthByDay,
        topBandwidthMedia,
        topBandwidthShares,
        popularFolders,
        shareConversion,
        expiringShares,
        blockedStats,
        blockedRecent,
        blockedByType,
        successfulAccessStats,
        folderBreakdown,
        viewsByDay,
        dbTableSizes,
        downloadsTotal,
        downloadsByDay,
        topFileDownloads,
        topFolderDownloads,
        timelineHourly,
        timelineMonthly,
        timelineLifetime,
        bwHourly,
        bwMonthly,
        bwLifetime,
        uniqueHourly,
        uniqueDaily,
        uniqueMonthly,
        uniqueLifetime,
        viewsHourly,
        viewsMonthly,
        viewsLifetime,
        downloadsHourly,
        downloadsMonthly,
        downloadsLifetime,
        pageLoadStats,
        sessionStats,
        dwellStats,
        topDwellMedia,
        downloadPerfStats,
        sortStats,
        viewStats,
        featureStats,
        foldersVisitedStats,
        networkStats,
        screenStats,
        scrollStats,
        cacheSavedStats,
        cacheSavedByDay,
        cacheSavedHourly,
        cacheSavedMonthly,
        cacheSavedLifetime
      ] = await Promise.all([
        query(`SELECT COUNT(*) as total, COUNT(DISTINCT COALESCE(device_id, ip_hash)) as unique_visitors FROM analytics_visits ${visitWhere}`, visitParams),
        query(`SELECT COALESCE(NULLIF(os, ''), 'Unknown') as name, COUNT(*) as count FROM analytics_visits ${visitWhere} GROUP BY name ORDER BY count DESC`, visitParams),
        query(`SELECT COALESCE(NULLIF(browser, ''), 'Unknown') as name, COUNT(*) as count FROM analytics_visits ${visitWhere} GROUP BY name ORDER BY count DESC`, visitParams),
        query(`SELECT COALESCE(NULLIF(device_type, ''), 'unknown') as name, COUNT(*) as count FROM analytics_visits ${visitWhere} GROUP BY name ORDER BY count DESC`, visitParams),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} created_at > NOW() - INTERVAL '30 days' GROUP BY day ORDER BY day`, visitParams),
        query(`SELECT ip, COUNT(*) as visits FROM analytics_visits ${visitWhere} GROUP BY ip ORDER BY visits DESC LIMIT 100`, visitParams),
        query(`SELECT EXTRACT(HOUR FROM created_at)::int as hour, COUNT(*) as count FROM analytics_visits ${visitWhere} GROUP BY hour ORDER BY hour`, visitParams),
        query(`SELECT referrer, path, COUNT(*) as count FROM analytics_visits ${visitWhere} GROUP BY referrer, path ORDER BY count DESC`, visitParams),
        query(`SELECT pg_database_size(current_database()) as size`),
        query(`SELECT COALESCE(SUM(bytes_served), 0) as bytes FROM media_analytics${mediaWhere}`),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, COALESCE(SUM(bytes_served), 0) as bytes FROM media_analytics WHERE created_at > NOW() - INTERVAL '30 days' ${mediaScope} GROUP BY day ORDER BY day`),
        query(`SELECT m.id, m.file_name, m.folder_path, COALESCE(SUM(a.bytes_served), 0) as bytes, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id WHERE a.media_id IS NOT NULL ${mediaScope} GROUP BY m.id, m.file_name, m.folder_path ORDER BY bytes DESC LIMIT 500`),
        query(`SELECT COALESCE(s.folder_path, s.media_id::text, a.share_token) as label, a.share_token, COALESCE(SUM(a.bytes_served), 0) as bytes, COUNT(*) as views FROM media_analytics a LEFT JOIN shared_folders s ON a.share_token = s.share_token WHERE a.share_token IS NOT NULL GROUP BY COALESCE(s.folder_path, s.media_id::text, a.share_token), a.share_token ORDER BY bytes DESC LIMIT 500`),
        query(`SELECT m.folder_path, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id WHERE a.media_id IS NOT NULL ${mediaScope} GROUP BY m.folder_path ORDER BY views DESC LIMIT 500`),
        query(`SELECT COALESCE(s.folder_path, s.media_id::text, v.share_token) as label, v.share_token, COUNT(*) as visits, COUNT(DISTINCT COALESCE(v.device_id, v.ip_hash)) as unique_visitors, (SELECT COUNT(*) FROM media_analytics a WHERE a.share_token = v.share_token) as media_views FROM analytics_visits v LEFT JOIN shared_folders s ON v.share_token = s.share_token WHERE v.share_token IS NOT NULL GROUP BY COALESCE(s.folder_path, s.media_id::text, v.share_token), v.share_token ORDER BY unique_visitors DESC LIMIT 500`),
        query(`SELECT s.share_token, s.folder_path, s.media_id, s.expires_at, s.is_active, u.email as creator_email FROM shared_folders s LEFT JOIN users u ON s.created_by = u.id WHERE s.is_active = true AND s.expires_at IS NOT NULL AND s.expires_at < NOW() + INTERVAL '7 days' ORDER BY s.expires_at ASC`),
        query(`SELECT COUNT(*) as count FROM analytics_visits WHERE action_type IN ('blocked_access', 'not_found', 'blocked_turnstile', 'blocked_rate_limit', 'blocked_login_lockout')`),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM analytics_visits WHERE action_type IN ('blocked_access', 'not_found', 'blocked_turnstile', 'blocked_rate_limit', 'blocked_login_lockout') AND created_at > NOW() - INTERVAL '7 days' GROUP BY day ORDER BY day`),
        query(`SELECT action_type as type, COUNT(*) as count FROM analytics_visits WHERE action_type IN ('blocked_access', 'not_found', 'blocked_turnstile', 'blocked_rate_limit', 'blocked_login_lockout') GROUP BY action_type`),
        query(`SELECT COUNT(*) as count FROM analytics_visits WHERE action_type IN ('view_shared_link', 'page_load', 'preview', 'stream', 'download', 'download_folder')`),
        query(`SELECT folder_path, COUNT(*) FILTER (WHERE mime_type LIKE 'image/%') as photos, COUNT(*) FILTER (WHERE mime_type LIKE 'video/%') as videos FROM media_files GROUP BY folder_path ORDER BY (COUNT(*) FILTER (WHERE mime_type LIKE 'image/%') + COUNT(*) FILTER (WHERE mime_type LIKE 'video/%')) DESC LIMIT 500`),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM media_analytics WHERE created_at > NOW() - INTERVAL '30 days' ${mediaScope} GROUP BY day ORDER BY day`),
        query(`SELECT c.relname as name, pg_total_relation_size(c.oid) as bytes FROM pg_class c WHERE c.relkind IN ('r', 'm') AND c.relnamespace = 'public'::regnamespace ORDER BY bytes DESC LIMIT 20`),
        query(`SELECT COUNT(*) as count FROM analytics_visits ${visitWhere}${visitWhere ? ' AND' : ' WHERE'} action_type IN ('download', 'download_folder')`, visitParams),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM analytics_visits ${downloadsByDayWhere} GROUP BY day ORDER BY day`, visitParams),
        query(`SELECT m.id, m.file_name, m.folder_path, COUNT(*) as downloads FROM analytics_visits a JOIN media_files m ON a.media_id = m.id ${downloadsFileWhere} GROUP BY m.id, m.file_name, m.folder_path ORDER BY downloads DESC LIMIT 500`, visitParams),
        query(`SELECT folder_path, COUNT(*) as downloads FROM analytics_visits ${downloadsFolderWhere} GROUP BY folder_path ORDER BY downloads DESC LIMIT 500`, visitParams),
        query(`SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits ${visitWhere} GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00') as point, COALESCE(SUM(bytes_served), 0) as bytes FROM media_analytics WHERE created_at > NOW() - INTERVAL '48 hours' ${mediaScope} GROUP BY point ORDER BY point`),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COALESCE(SUM(bytes_served), 0) as bytes FROM media_analytics WHERE created_at > NOW() - INTERVAL '24 months' ${mediaScope} GROUP BY point ORDER BY point`),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COALESCE(SUM(bytes_served), 0) as bytes FROM media_analytics WHERE 1=1 ${mediaScope} GROUP BY point ORDER BY point`),
        query(`SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(DISTINCT COALESCE(device_id, ip_hash)) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as point, COUNT(DISTINCT COALESCE(device_id, ip_hash)) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} created_at > NOW() - INTERVAL '30 days' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(DISTINCT COALESCE(device_id, ip_hash)) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(DISTINCT COALESCE(device_id, ip_hash)) as count FROM analytics_visits ${visitWhere} GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(*) as count FROM media_analytics WHERE created_at > NOW() - INTERVAL '48 hours' ${mediaScope} GROUP BY point ORDER BY point`),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(*) as count FROM media_analytics WHERE created_at > NOW() - INTERVAL '24 months' ${mediaScope} GROUP BY point ORDER BY point`),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(*) as count FROM media_analytics WHERE 1=1 ${mediaScope} GROUP BY point ORDER BY point`),
        query(`SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} action_type IN ('download', 'download_folder') AND created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} action_type IN ('download', 'download_folder') AND created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} action_type IN ('download', 'download_folder') GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT COUNT(*) as samples, ROUND(AVG(page_load_ms)) as avg_load_ms, MIN(page_load_ms) as min_load_ms, MAX(page_load_ms) as max_load_ms, ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY page_load_ms)) as p95_load_ms, COUNT(*) FILTER (WHERE page_load_ms < 200) as under_200ms, COUNT(*) FILTER (WHERE page_load_ms >= 200 AND page_load_ms < 500) as ms200_to_500, COUNT(*) FILTER (WHERE page_load_ms >= 500 AND page_load_ms < 1000) as ms500_to_1s, COUNT(*) FILTER (WHERE page_load_ms >= 1000 AND page_load_ms < 2000) as s1_to_2s, COUNT(*) FILTER (WHERE page_load_ms >= 2000 AND page_load_ms < 5000) as s2_to_5s, COUNT(*) FILTER (WHERE page_load_ms >= 5000) as over_5s FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} page_load_ms IS NOT NULL AND page_load_ms > 0`, visitParams),
        query(`SELECT ROUND(AVG(s.session_duration_s)) as avg_session_s, MAX(s.session_duration_s) as max_session_s, COUNT(*) FILTER (WHERE s.session_duration_s < 30) as under_30s, COUNT(*) FILTER (WHERE s.session_duration_s >= 30 AND s.session_duration_s < 180) as s30_to_3m, COUNT(*) FILTER (WHERE s.session_duration_s >= 180 AND s.session_duration_s < 600) as m3_to_10m, COUNT(*) FILTER (WHERE s.session_duration_s >= 600 AND s.session_duration_s < 900) as m10_to_15m, COUNT(*) FILTER (WHERE s.session_duration_s >= 900 AND s.session_duration_s < 1800) as m15_to_30m, COUNT(*) FILTER (WHERE s.session_duration_s >= 1800 AND s.session_duration_s < 3600) as m30_to_1h, COUNT(*) FILTER (WHERE s.session_duration_s >= 3600) as over_1h FROM (SELECT MAX(session_duration_s) as session_duration_s FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} session_duration_s IS NOT NULL AND session_duration_s > 0 GROUP BY COALESCE(device_id, ip_hash), date_trunc('hour', created_at)) s`, visitParams),
        query(`SELECT ROUND(AVG(photo_view_ms)) as avg_dwell_ms, MAX(photo_view_ms) as max_dwell_ms, COUNT(*) FILTER (WHERE photo_view_ms < 1000) as under_1s, COUNT(*) FILTER (WHERE photo_view_ms >= 1000 AND photo_view_ms < 3000) as s1_to_3s, COUNT(*) FILTER (WHERE photo_view_ms >= 3000 AND photo_view_ms < 5000) as s3_to_5s, COUNT(*) FILTER (WHERE photo_view_ms >= 5000 AND photo_view_ms < 10000) as s5_to_10s, COUNT(*) FILTER (WHERE photo_view_ms >= 10000 AND photo_view_ms < 30000) as s10_to_30s, COUNT(*) FILTER (WHERE photo_view_ms >= 30000) as over_30s FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} photo_view_ms IS NOT NULL AND photo_view_ms > 0`, visitParams),
        query(`SELECT m.id, m.file_name, m.folder_path, ROUND(AVG(a.photo_view_ms)) as avg_dwell_ms, SUM(a.photo_view_ms) as total_dwell_ms, COUNT(*) as views FROM analytics_visits a JOIN media_files m ON a.media_id = m.id ${visitWhere ? visitWhere + ' AND' : 'WHERE'} a.photo_view_ms IS NOT NULL AND a.photo_view_ms > 0 GROUP BY m.id, m.file_name, m.folder_path ORDER BY total_dwell_ms DESC LIMIT 20`, visitParams),
        query(`SELECT COUNT(*) as samples, ROUND(AVG(download_time_ms)) as avg_download_ms, MIN(download_time_ms) as min_download_ms, MAX(download_time_ms) as max_download_ms FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} download_time_ms IS NOT NULL AND download_time_ms > 0`, visitParams),
        query(`SELECT sort_mode as name, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} action_type IN ('page_load', 'sort_change') AND sort_mode IS NOT NULL GROUP BY sort_mode ORDER BY count DESC`, visitParams),
        query(`SELECT view_mode as name, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} action_type IN ('page_load', 'view_mode_change') AND view_mode IS NOT NULL GROUP BY view_mode ORDER BY count DESC`, visitParams),
        query(`SELECT f as name, COUNT(*) as count FROM analytics_visits a, unnest(a.features_used) as f ${visitWhere ? visitWhere + ' AND' : 'WHERE'} a.features_used IS NOT NULL AND a.action_type = 'feature_interaction' GROUP BY f ORDER BY count DESC`, visitParams),
        query(`SELECT f as folder, COUNT(*) as count FROM analytics_visits a, unnest(a.folders_visited) as f ${visitWhere ? visitWhere + ' AND' : 'WHERE'} a.folders_visited IS NOT NULL AND a.action_type = 'folder_visit' GROUP BY f ORDER BY count DESC LIMIT 30`, visitParams),
        query(`SELECT network_type as name, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} network_type IS NOT NULL GROUP BY network_type ORDER BY count DESC`, visitParams),
        query(`SELECT screen_res as name, COUNT(*) as count FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} screen_res IS NOT NULL GROUP BY screen_res ORDER BY count DESC LIMIT 15`, visitParams),
        query(`SELECT ROUND(AVG(scroll_depth_pct)) as avg_scroll_pct, COUNT(*) FILTER (WHERE scroll_depth_pct <= 25) as pct_0_to_25, COUNT(*) FILTER (WHERE scroll_depth_pct > 25 AND scroll_depth_pct <= 50) as pct_25_to_50, COUNT(*) FILTER (WHERE scroll_depth_pct > 50 AND scroll_depth_pct <= 75) as pct_50_to_75, COUNT(*) FILTER (WHERE scroll_depth_pct > 75 AND scroll_depth_pct < 100) as pct_75_to_99, COUNT(*) FILTER (WHERE scroll_depth_pct >= 100) as pct_100 FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} scroll_depth_pct IS NOT NULL AND scroll_depth_pct > 0`, visitParams),
        query(`SELECT COALESCE(SUM(cache_bytes_saved), 0) as bytes_saved, COALESCE(SUM(cache_hits), 0) as hits, COALESCE(SUM(cache_misses), 0) as misses FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} (cache_bytes_saved IS NOT NULL OR cache_hits IS NOT NULL)`, visitParams),
        query(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, COALESCE(SUM(cache_bytes_saved), 0) as bytes, COALESCE(SUM(cache_hits), 0) as hits, COALESCE(SUM(cache_misses), 0) as misses FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} (cache_bytes_saved IS NOT NULL OR cache_hits IS NOT NULL) AND created_at > NOW() - INTERVAL '30 days' GROUP BY day ORDER BY day`, visitParams),
        query(`SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD HH24:00') as point, COALESCE(SUM(cache_bytes_saved), 0) as bytes FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} cache_bytes_saved > 0 AND created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COALESCE(SUM(cache_bytes_saved), 0) as bytes FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} cache_bytes_saved > 0 AND created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`, visitParams),
        query(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') as point, COALESCE(SUM(cache_bytes_saved), 0) as bytes FROM analytics_visits ${visitWhere ? visitWhere + ' AND' : 'WHERE'} cache_bytes_saved > 0 GROUP BY point ORDER BY point`, visitParams)
      ]);

      const { size: cacheSize, breakdown: cacheBreakdown } = await CacheTrackerService.getCacheStats();

      const toInt = (v: any) => {
        if (v === null || v === undefined) return 0;
        const n = parseInt(v, 10);
        return Number.isNaN(n) ? 0 : n;
      };

      const cacheHitsTotal = toInt(cacheSavedStats.rows[0]?.hits);
      const cacheMissesTotal = toInt(cacheSavedStats.rows[0]?.misses);
      const cacheReqTotal = cacheHitsTotal + cacheMissesTotal;
      const cacheHitRatio = cacheReqTotal > 0 ? Math.round((cacheHitsTotal / cacheReqTotal) * 100) : 0;

      // Normalize referrers into source buckets (Direct, domain, ...) and drop spam
      const selfHost = (() => {
        return getAppUrl().hostname;
      })();
      const refMap = new Map<string, number>();
      for (const r of rawReferrers.rows) {
        const { name, spam } = normalizeReferrer(r.referrer, selfHost, r.path);
        if (filterSpam && spam) continue;
        refMap.set(name, (refMap.get(name) || 0) + toInt(r.count));
      }
      const topReferrers = [...refMap.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 500);

      const topShares = await query(`
        SELECT 
          COALESCE(s.folder_path, s.media_id::text) as folder_path,
          COUNT(*) as views
        FROM media_analytics a
        LEFT JOIN shared_folders s ON a.share_token = s.share_token
        WHERE a.share_token IS NOT NULL
        GROUP BY COALESCE(s.folder_path, s.media_id::text)
        ORDER BY views DESC
        LIMIT 500
      `);

      const topMedia = await query(`
        SELECT 
          m.id,
          m.file_name,
          m.folder_path,
          COUNT(*) as views
        FROM media_analytics a
        JOIN media_files m ON a.media_id = m.id
        WHERE a.media_id IS NOT NULL AND a.share_token IS NOT NULL
        GROUP BY m.id, m.file_name, m.folder_path
        ORDER BY views DESC
        LIMIT 500
      `);

      const normBreakdown = (rows: any[]) => rows.map(r => ({ name: r.name, count: toInt(r.count) }));
      const normIPs = (rows: any[]) => rows.map(r => ({ ip: r.ip, visits: toInt(r.visits) }));

      const responsePayload = {
        filters: {
          filterBots,
          filterSpam
        },
        stats: {
          photos: {
            count: toInt(photosStats.rows[0].count),
            size: toInt(photosStats.rows[0].size)
          },
          videos: {
            count: toInt(videosStats.rows[0].count),
            size: toInt(videosStats.rows[0].size)
          },
          visits: toInt(visitsStats.rows[0].count),
          visitors: {
            total: toInt(visitorStats.rows[0].total),
            unique: toInt(visitorStats.rows[0].unique_visitors)
          },
          bandwidth: toInt(bandwidthTotal.rows[0].bytes),
          cacheSaved: {
            bytes: toInt(cacheSavedStats.rows[0]?.bytes_saved),
            hits: cacheHitsTotal,
            misses: cacheMissesTotal,
            hitRatio: cacheHitRatio
          },
          downloads: toInt(downloadsTotal.rows[0].count),
          cache: { size: cacheSize },
          db: { size: toInt(dbSizeRes.rows[0].size) }
        },
        topShares: topShares.rows.map(r => ({ folder_path: r.folder_path, views: toInt(r.views) })),
        topMedia: topMedia.rows.map(r => ({ id: r.id, file_name: r.file_name, folder_path: r.folder_path, views: toInt(r.views) })),
        osBreakdown: normBreakdown(osStats.rows),
        browserBreakdown: normBreakdown(browserStats.rows),
        deviceBreakdown: normBreakdown(deviceStats.rows),
        timeline: timeline.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
        topIPs: await enrichIPs(topIPs.rows),
        topReferrers,
        peakHours: peakHours.rows.map(r => ({ hour: toInt(r.hour), count: toInt(r.count) })),
        bandwidthByDay: bandwidthByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
        cacheSavedByDay: cacheSavedByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes), hits: toInt(r.hits), misses: toInt(r.misses) })),
        topBandwidthMedia: topBandwidthMedia.rows.map(r => ({ id: r.id, file_name: r.file_name, folder_path: r.folder_path, bytes: toInt(r.bytes), views: toInt(r.views) })),
        topBandwidthShares: topBandwidthShares.rows.map(r => ({ label: r.label, share_token: r.share_token, bytes: toInt(r.bytes), views: toInt(r.views) })),
        popularFolders: popularFolders.rows.map(r => ({ folder_path: r.folder_path, views: toInt(r.views) })),
        shareConversion: shareConversion.rows.map(r => ({ label: r.label, share_token: r.share_token, visits: toInt(r.visits), unique_visitors: toInt(r.unique_visitors), media_views: toInt(r.media_views) })),
        expiringShares: expiringShares.rows,
        blockedAttempts: {
          total: toInt(blockedStats.rows[0].count),
          recent: blockedRecent.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
          breakdown: {
            turnstile: toInt(blockedByType.rows.find(r => r.type === 'blocked_turnstile')?.count),
            rateLimit: toInt(blockedByType.rows.find(r => r.type === 'blocked_rate_limit')?.count),
            unauthorized: toInt(blockedByType.rows.find(r => r.type === 'blocked_access')?.count),
            loginLockout: toInt(blockedByType.rows.find(r => r.type === 'blocked_login_lockout')?.count),
            notFound: toInt(blockedByType.rows.find(r => r.type === 'not_found')?.count)
          },
          successfulTotal: toInt(successfulAccessStats.rows[0].count)
        },
        folderBreakdown: folderBreakdown.rows.map(r => ({ folder_path: r.folder_path, photos: toInt(r.photos), videos: toInt(r.videos) })),
        viewsByDay: viewsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
        cacheBreakdown: cacheBreakdown.map(r => ({ name: r.name, bytes: r.bytes })),
        dbTableSizes: dbTableSizes.rows.map(r => ({ name: r.name, bytes: toInt(r.bytes) })),
        downloadsByDay: downloadsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
        topFileDownloads: topFileDownloads.rows.map(r => ({ id: r.id, file_name: r.file_name, folder_path: r.folder_path, downloads: toInt(r.downloads) })),
        topFolderDownloads: topFolderDownloads.rows.map(r => ({ folder_path: r.folder_path, downloads: toInt(r.downloads) })),
        timelines: {
          visits: {
            hourly: timelineHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: timeline.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
            monthly: timelineMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: timelineLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          uniqueVisitors: {
            hourly: uniqueHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: uniqueDaily.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            monthly: uniqueMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: uniqueLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          mediaViews: {
            hourly: viewsHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: viewsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
            monthly: viewsMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: viewsLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          bandwidth: {
            hourly: bwHourly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            daily: bandwidthByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
            monthly: bwMonthly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            lifetime: bwLifetime.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) }))
          },
          bandwidthSaved: {
            hourly: cacheSavedHourly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            daily: cacheSavedByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
            monthly: cacheSavedMonthly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            lifetime: cacheSavedLifetime.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) }))
          },
          downloads: {
            hourly: downloadsHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: downloadsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
            monthly: downloadsMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: downloadsLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          hourly: timelineHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
          daily: timeline.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
          monthly: timelineMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
          lifetime: timelineLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
        },
        bandwidthTimelines: {
          hourly: bwHourly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
          daily: bandwidthByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
          monthly: bwMonthly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
          lifetime: bwLifetime.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) }))
        },
        technical: {
          pageLoad: {
            avgMs: toInt(pageLoadStats.rows[0]?.avg_load_ms),
            minMs: toInt(pageLoadStats.rows[0]?.min_load_ms),
            maxMs: toInt(pageLoadStats.rows[0]?.max_load_ms),
            p95Ms: toInt(pageLoadStats.rows[0]?.p95_load_ms),
            samples: toInt(pageLoadStats.rows[0]?.samples),
            distribution: [
              { name: '< 200ms', count: toInt(pageLoadStats.rows[0]?.under_200ms) },
              { name: '200ms - 500ms', count: toInt(pageLoadStats.rows[0]?.ms200_to_500) },
              { name: '500ms - 1s', count: toInt(pageLoadStats.rows[0]?.ms500_to_1s) },
              { name: '1s - 2s', count: toInt(pageLoadStats.rows[0]?.s1_to_2s) },
              { name: '2s - 5s', count: toInt(pageLoadStats.rows[0]?.s2_to_5s) },
              { name: '> 5s', count: toInt(pageLoadStats.rows[0]?.over_5s) }
            ]
          },
          sessionTime: {
            avgSeconds: toInt(sessionStats.rows[0]?.avg_session_s),
            maxSeconds: toInt(sessionStats.rows[0]?.max_session_s),
            distribution: [
              { name: '< 30s', count: toInt(sessionStats.rows[0]?.under_30s) },
              { name: '30s - 3m', count: toInt(sessionStats.rows[0]?.s30_to_3m) },
              { name: '3m - 10m', count: toInt(sessionStats.rows[0]?.m3_to_10m) },
              { name: '10m - 15m', count: toInt(sessionStats.rows[0]?.m10_to_15m) },
              { name: '15m - 30m', count: toInt(sessionStats.rows[0]?.m15_to_30m) },
              { name: '30m - 1h', count: toInt(sessionStats.rows[0]?.m30_to_1h) },
              { name: '> 1h', count: toInt(sessionStats.rows[0]?.over_1h) }
            ]
          },
          photoDwell: {
            avgMs: toInt(dwellStats.rows[0]?.avg_dwell_ms),
            maxMs: toInt(dwellStats.rows[0]?.max_dwell_ms),
            distribution: [
              { name: '< 1s', count: toInt(dwellStats.rows[0]?.under_1s) },
              { name: '1s - 3s', count: toInt(dwellStats.rows[0]?.s1_to_3s) },
              { name: '3s - 5s', count: toInt(dwellStats.rows[0]?.s3_to_5s) },
              { name: '5s - 10s', count: toInt(dwellStats.rows[0]?.s5_to_10s) },
              { name: '10s - 30s', count: toInt(dwellStats.rows[0]?.s10_to_30s) },
              { name: '> 30s', count: toInt(dwellStats.rows[0]?.over_30s) }
            ],
            topMedia: topDwellMedia.rows.map(r => ({
              id: r.id,
              file_name: r.file_name,
              folder_path: r.folder_path,
              avg_dwell_s: Number((toInt(r.avg_dwell_ms) / 1000).toFixed(1)),
              total_dwell_s: Math.round(toInt(r.total_dwell_ms) / 1000),
              views: toInt(r.views)
            }))
          },
          downloads: {
            avgDownloadMs: toInt(downloadPerfStats.rows[0]?.avg_download_ms),
            minDownloadMs: toInt(downloadPerfStats.rows[0]?.min_download_ms),
            maxDownloadMs: toInt(downloadPerfStats.rows[0]?.max_download_ms),
            samples: toInt(downloadPerfStats.rows[0]?.samples)
          },
          sortModes: sortStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          viewModes: viewStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          featuresUsed: featureStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          foldersVisited: foldersVisitedStats.rows.map(r => ({ folder: r.folder, count: toInt(r.count) })),
          networkBreakdown: networkStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          screenResolutions: screenStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          avgScrollDepth: toInt(scrollStats.rows[0]?.avg_scroll_pct),
          scrollDepth: {
            avgPct: toInt(scrollStats.rows[0]?.avg_scroll_pct),
            distribution: [
              { name: '0% - 25%', count: toInt(scrollStats.rows[0]?.pct_0_to_25) },
              { name: '25% - 50%', count: toInt(scrollStats.rows[0]?.pct_25_to_50) },
              { name: '50% - 75%', count: toInt(scrollStats.rows[0]?.pct_50_to_75) },
              { name: '75% - 99%', count: toInt(scrollStats.rows[0]?.pct_75_to_99) },
              { name: '100% (Reached Bottom)', count: toInt(scrollStats.rows[0]?.pct_100) }
            ]
          },
          cacheEfficiency: {
            bytesSaved: toInt(cacheSavedStats.rows[0]?.bytes_saved),
            hits: cacheHitsTotal,
            misses: cacheMissesTotal,
            hitRatio: cacheHitRatio
          }
        }
      };

      redis.set(cacheKey, JSON.stringify(responsePayload), 'EX', 600).catch(() => {});
      return reply.send(responsePayload);
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  // Folder-scoped analytics. Mirrors the global analytics response shape but filters
  // everything to a single folder (optionally including its descendants) and lets the
  // caller narrow to shared-link traffic, or to one specific shared link.
  fastify.get('/api/admin/analytics/folder', async (request, reply) => {
    try {
      const { path: folderPath = '', includeDescendants = '0', scope = 'all', shareToken = '', refresh, nocache } = request.query as any;
      const descend = includeDescendants === '1';
      const shareOnly = scope === 'shares';

      // Analytics filtering preferences (bot traffic / referrer spam) - same as global
      const prefRes = await query(`SELECT key, value FROM admin_settings WHERE key IN ('analytics_filter_bots', 'analytics_filter_spam')`);
      const pref = (key: string, def: boolean) => {
        const row = prefRes.rows.find((r: any) => r.key === key);
        if (!row) return def;
        return typeof row.value === 'string' ? row.value === 'true' : !!row.value;
      };
      const filterBots = pref('analytics_filter_bots', false);
      const filterSpam = pref('analytics_filter_spam', false);

      const cacheKey = `admin:analytics:folder:${folderPath}:${descend ? 1 : 0}:${scope}:${shareToken || ''}:${filterBots ? 1 : 0}:${filterSpam ? 1 : 0}`;
      if (!refresh && !nocache) {
        try {
          const cached = await redis.get(cacheKey);
          if (cached) {
            return reply.send(JSON.parse(cached));
          }
        } catch (err) {
          // Redis fallback
        }
      }

      await AnalyticsService.flushToPostgres();

      // Each query builds its own params (contiguous, starting at $1) so Postgres can
      // infer parameter types; unused placeholders in the bind array would error.
      const run = (build: (p: (v: any) => string) => string) => {
        const params: any[] = [];
        const p = (v: any) => { params.push(v); return `$${params.length}`; };
        return query(build(p), params);
      };

      const folderCond = (col: string, p: (v: any) => string) =>
        descend
          ? `(${col} = ${p(folderPath)} OR ${col} LIKE ${p(folderPath + '/%')})`
          : `${col} = ${p(folderPath)}`;

      const shareCond = (col: string, p: (v: any) => string) => {
        if (!shareOnly) return '';
        return shareToken ? `${col} = ${p(shareToken)}` : `${col} IS NOT NULL`;
      };

      // Visitor scope: visits to the folder or its subfolders, media visited inside, shares of this folder, or folder downloads.
      const visitorFolder = (p: (v: any) => string) => `(
        ${folderCond('a.folder_path', p)}
        OR (a.folders_visited IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(a.folders_visited) fv WHERE ${descend ? `(fv = ${p(folderPath)} OR fv LIKE ${p(folderPath + '/%')})` : `fv = ${p(folderPath)}`}))
        OR (a.media_id IS NOT NULL AND EXISTS (SELECT 1 FROM media_files m WHERE m.id = a.media_id AND ${folderCond('m.folder_path', p)}))
        OR (a.share_token IS NOT NULL AND EXISTS (SELECT 1 FROM shared_folders s WHERE s.share_token = a.share_token AND ${folderCond('s.folder_path', p)}))
      )`;
      const botCond = (p: (v: any) => string) => (filterBots ? `a.device_type <> ${p('bot')}` : '');
      const spamCond = (p: (v: any) => string) => {
        if (!filterSpam) return '';
        const spamConds: string[] = [];
        for (const d of SPAM_DOMAINS) spamConds.push(`a.referrer ILIKE ${p('%' + d + '%')}`);
        for (const s of SPAM_SUBSTRINGS) spamConds.push(`a.referrer ILIKE ${p('%' + s + '%')}`);
        return `(a.referrer IS NULL OR NOT (${spamConds.join(' OR ')}))`;
      };
      const visitorWhere = (p: (v: any) => string) =>
        `WHERE ${[visitorFolder(p), shareCond('a.share_token', p), botCond(p), spamCond(p)].filter(Boolean).join(' AND ')}`;
      const visitorWhereDate = (p: (v: any) => string, days: string) => `${visitorWhere(p)} AND a.created_at > NOW() - INTERVAL '${days} days'`;

      const mediaWhere = (p: (v: any) => string) =>
        `WHERE ${[folderCond('m.folder_path', p), shareCond('a.share_token', p)].filter(Boolean).join(' AND ')}`;

      const shareLabel = `COALESCE(s.folder_path, s.media_id::text, a.share_token)`;
      const sharesOnly = (p: (v: any) => string) => `AND a.share_token IS NOT NULL${shareOnly && shareToken ? ` AND a.share_token = ${p(shareToken)}` : ''}`;
      const downloadShare = (p: (v: any) => string) => (shareOnly ? (shareToken ? ` AND a.share_token = ${p(shareToken)}` : ` AND a.share_token IS NOT NULL`) : '');

      const selfHost = (() => {
        return getAppUrl().hostname;
      })();

      const [
        photosStats,
        videosStats,
        availableShares,
        visitsStats,
        visitorStats,
        osStats,
        browserStats,
        deviceStats,
        timeline,
        topIPs,
        peakHours,
        rawReferrers,
        bandwidthTotal,
        bandwidthByDay,
        topBandwidthMedia,
        topBandwidthShares,
        popularFolders,
        shareConversion,
        blockedStats,
        blockedRecent,
        blockedByType,
        successfulAccessStats,
        folderBreakdown,
        viewsByDay,
        downloadsTotal,
        downloadsByDay,
        topFileDownloads,
        topFolderDownloads,
        topShares,
        topMedia,
        expiringShares,
        timelineHourly,
        timelineMonthly,
        timelineLifetime,
        bwHourly,
        bwMonthly,
        bwLifetime,
        uniqueHourly,
        uniqueDaily,
        uniqueMonthly,
        uniqueLifetime,
        viewsHourly,
        viewsMonthly,
        viewsLifetime,
        downloadsHourly,
        downloadsMonthly,
        downloadsLifetime,
        pageLoadStats,
        sessionStats,
        dwellStats,
        topDwellMedia,
        downloadPerfStats,
        sortStats,
        viewStats,
        featureStats,
        foldersVisitedStats,
        networkStats,
        screenStats,
        scrollStats,
        cacheSavedStats,
        cacheSavedByDay,
        cacheSavedHourly,
        cacheSavedMonthly,
        cacheSavedLifetime
      ] = await Promise.all([
        run(p => `SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size FROM media_files WHERE mime_type LIKE 'image/%' AND ${folderCond('folder_path', p)}`),
        run(p => `SELECT COUNT(*) as count, COALESCE(SUM(size_bytes), 0) as size FROM media_files WHERE mime_type LIKE 'video/%' AND ${folderCond('folder_path', p)}`),
        run(p => `SELECT share_token, COALESCE(folder_path, share_token) as label FROM shared_folders WHERE is_active = true AND ${folderCond('folder_path', p)} ORDER BY created_at DESC`),
        run(p => `SELECT COUNT(*) as count FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)}`),
        run(p => `SELECT COUNT(*) as total, COUNT(DISTINCT COALESCE(a.device_id, a.ip_hash)) as unique_visitors FROM analytics_visits a ${visitorWhere(p)}`),
        run(p => `SELECT COALESCE(NULLIF(a.os, ''), 'Unknown') as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY name ORDER BY count DESC`),
        run(p => `SELECT COALESCE(NULLIF(a.browser, ''), 'Unknown') as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY name ORDER BY count DESC`),
        run(p => `SELECT COALESCE(NULLIF(a.device_type, ''), 'unknown') as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY name ORDER BY count DESC`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM analytics_visits a ${visitorWhereDate(p, '30')} GROUP BY day ORDER BY day`),
        run(p => `SELECT a.ip, COUNT(*) as visits FROM analytics_visits a ${visitorWhere(p)} GROUP BY a.ip ORDER BY visits DESC LIMIT 100`),
        run(p => `SELECT EXTRACT(HOUR FROM a.created_at)::int as hour, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY hour ORDER BY hour`),
        run(p => `SELECT a.referrer, a.path, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY a.referrer, a.path ORDER BY count DESC`),
        run(p => `SELECT COALESCE(SUM(a.bytes_served), 0) as bytes FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)}`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as day, COALESCE(SUM(a.bytes_served), 0) as bytes FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} AND a.created_at > NOW() - INTERVAL '30 days' GROUP BY day ORDER BY day`),
        run(p => `SELECT m.id, m.file_name, m.folder_path, COALESCE(SUM(a.bytes_served), 0) as bytes, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} GROUP BY m.id, m.file_name, m.folder_path ORDER BY bytes DESC LIMIT 500`),
        run(p => `SELECT ${shareLabel} as label, a.share_token, COALESCE(SUM(a.bytes_served), 0) as bytes, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id LEFT JOIN shared_folders s ON a.share_token = s.share_token ${mediaWhere(p)} GROUP BY ${shareLabel}, a.share_token ORDER BY bytes DESC LIMIT 500`),
        run(p => `SELECT m.folder_path, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} GROUP BY m.folder_path ORDER BY views DESC LIMIT 500`),
        run(p => `SELECT COALESCE(s.folder_path, s.media_id::text, v.share_token) as label, v.share_token, COUNT(*) as visits, COUNT(DISTINCT COALESCE(v.device_id, v.ip_hash)) as unique_visitors, (SELECT COUNT(*) FROM media_analytics ma JOIN media_files mm ON ma.media_id = mm.id WHERE ma.share_token = v.share_token AND ${folderCond('mm.folder_path', p)}) as media_views FROM analytics_visits v LEFT JOIN shared_folders s ON v.share_token = s.share_token WHERE ${folderCond('s.folder_path', p)} AND v.share_token IS NOT NULL${shareOnly && shareToken ? ` AND v.share_token = ${p(shareToken)}` : ''} GROUP BY COALESCE(s.folder_path, s.media_id::text, v.share_token), v.share_token ORDER BY unique_visitors DESC LIMIT 500`),
        run(p => `SELECT COUNT(*) as count FROM analytics_visits a WHERE ${visitorFolder(p)} AND a.action_type IN ('blocked_access', 'not_found', 'blocked_turnstile', 'blocked_rate_limit', 'blocked_login_lockout')`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM analytics_visits a WHERE ${visitorFolder(p)} AND a.action_type IN ('blocked_access', 'not_found', 'blocked_turnstile', 'blocked_rate_limit', 'blocked_login_lockout') AND a.created_at > NOW() - INTERVAL '7 days' GROUP BY day ORDER BY day`),
        run(p => `SELECT a.action_type as type, COUNT(*) as count FROM analytics_visits a WHERE ${visitorFolder(p)} AND a.action_type IN ('blocked_access', 'not_found', 'blocked_turnstile', 'blocked_rate_limit', 'blocked_login_lockout') GROUP BY a.action_type`),
        run(p => `SELECT COUNT(*) as count FROM analytics_visits a WHERE ${visitorFolder(p)} AND a.action_type IN ('view_shared_link', 'page_load', 'preview', 'stream', 'download', 'download_folder')`),
        run(p => `SELECT folder_path, COUNT(*) FILTER (WHERE mime_type LIKE 'image/%') as photos, COUNT(*) FILTER (WHERE mime_type LIKE 'video/%') as videos FROM media_files WHERE ${folderCond('folder_path', p)} GROUP BY folder_path ORDER BY (COUNT(*) FILTER (WHERE mime_type LIKE 'image/%') + COUNT(*) FILTER (WHERE mime_type LIKE 'video/%')) DESC LIMIT 500`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} AND a.created_at > NOW() - INTERVAL '30 days' GROUP BY day ORDER BY day`),
        run(p => `SELECT COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.action_type IN ('download', 'download_folder')`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as day, COUNT(*) as count FROM analytics_visits a JOIN media_files m ON a.media_id = m.id WHERE a.action_type = 'download' AND ${folderCond('m.folder_path', p)}${downloadShare(p)} AND a.created_at > NOW() - INTERVAL '30 days' GROUP BY day ORDER BY day`),
        run(p => `SELECT m.id, m.file_name, m.folder_path, COUNT(*) as downloads FROM analytics_visits a JOIN media_files m ON a.media_id = m.id WHERE a.action_type = 'download' AND ${folderCond('m.folder_path', p)}${downloadShare(p)} GROUP BY m.id, m.file_name, m.folder_path ORDER BY downloads DESC LIMIT 500`),
        run(p => `SELECT a.folder_path, COUNT(*) as downloads FROM analytics_visits a WHERE a.action_type = 'download_folder' AND ${folderCond('a.folder_path', p)}${downloadShare(p)} GROUP BY a.folder_path ORDER BY downloads DESC LIMIT 500`),
        run(p => `SELECT COALESCE(s.folder_path, s.media_id::text) as folder_path, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id LEFT JOIN shared_folders s ON a.share_token = s.share_token ${mediaWhere(p)} ${sharesOnly(p)} GROUP BY COALESCE(s.folder_path, s.media_id::text) ORDER BY views DESC LIMIT 500`),
        run(p => `SELECT m.id, m.file_name, m.folder_path, COUNT(*) as views FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} ${sharesOnly(p)} GROUP BY m.id, m.file_name, m.folder_path ORDER BY views DESC LIMIT 500`),
        run(p => `SELECT s.share_token, s.folder_path, s.media_id, s.expires_at, s.is_active, u.email as creator_email FROM shared_folders s LEFT JOIN users u ON s.created_by = u.id WHERE s.is_active = true AND s.expires_at IS NOT NULL AND s.expires_at < NOW() + INTERVAL '7 days' AND ${folderCond('s.folder_path', p)} ORDER BY s.expires_at ASC`),
        run(p => `SELECT to_char(date_trunc('hour', a.created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('hour', a.created_at), 'YYYY-MM-DD HH24:00') as point, COALESCE(SUM(a.bytes_served), 0) as bytes FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} AND a.created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COALESCE(SUM(a.bytes_served), 0) as bytes FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} AND a.created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COALESCE(SUM(a.bytes_served), 0) as bytes FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('hour', a.created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(DISTINCT COALESCE(a.device_id, a.ip_hash)) as count FROM analytics_visits a ${visitorWhere(p)} AND a.created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as point, COUNT(DISTINCT COALESCE(a.device_id, a.ip_hash)) as count FROM analytics_visits a ${visitorWhereDate(p, '30')} GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(DISTINCT COALESCE(a.device_id, a.ip_hash)) as count FROM analytics_visits a ${visitorWhere(p)} AND a.created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(DISTINCT COALESCE(a.device_id, a.ip_hash)) as count FROM analytics_visits a ${visitorWhere(p)} GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('hour', a.created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(*) as count FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} AND a.created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(*) as count FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} AND a.created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(*) as count FROM media_analytics a JOIN media_files m ON a.media_id = m.id ${mediaWhere(p)} GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('hour', a.created_at), 'YYYY-MM-DD HH24:00') as point, COUNT(*) as count FROM analytics_visits a WHERE a.action_type IN ('download', 'download_folder') AND ${visitorFolder(p)} AND a.created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits a WHERE a.action_type IN ('download', 'download_folder') AND ${visitorFolder(p)} AND a.created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COUNT(*) as count FROM analytics_visits a WHERE a.action_type IN ('download', 'download_folder') AND ${visitorFolder(p)} GROUP BY point ORDER BY point`),
        run(p => `SELECT COUNT(*) as samples, ROUND(AVG(a.page_load_ms)) as avg_load_ms, MIN(a.page_load_ms) as min_load_ms, MAX(a.page_load_ms) as max_load_ms, ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY a.page_load_ms)) as p95_load_ms, COUNT(*) FILTER (WHERE a.page_load_ms < 200) as under_200ms, COUNT(*) FILTER (WHERE a.page_load_ms >= 200 AND a.page_load_ms < 500) as ms200_to_500, COUNT(*) FILTER (WHERE a.page_load_ms >= 500 AND a.page_load_ms < 1000) as ms500_to_1s, COUNT(*) FILTER (WHERE a.page_load_ms >= 1000 AND a.page_load_ms < 2000) as s1_to_2s, COUNT(*) FILTER (WHERE a.page_load_ms >= 2000 AND a.page_load_ms < 5000) as s2_to_5s, COUNT(*) FILTER (WHERE a.page_load_ms >= 5000) as over_5s FROM analytics_visits a ${visitorWhere(p)} AND a.page_load_ms IS NOT NULL AND a.page_load_ms > 0`),
        run(p => `SELECT ROUND(AVG(s.session_duration_s)) as avg_session_s, MAX(s.session_duration_s) as max_session_s, COUNT(*) FILTER (WHERE s.session_duration_s < 30) as under_30s, COUNT(*) FILTER (WHERE s.session_duration_s >= 30 AND s.session_duration_s < 180) as s30_to_3m, COUNT(*) FILTER (WHERE s.session_duration_s >= 180 AND s.session_duration_s < 600) as m3_to_10m, COUNT(*) FILTER (WHERE s.session_duration_s >= 600 AND s.session_duration_s < 900) as m10_to_15m, COUNT(*) FILTER (WHERE s.session_duration_s >= 900 AND s.session_duration_s < 1800) as m15_to_30m, COUNT(*) FILTER (WHERE s.session_duration_s >= 1800 AND s.session_duration_s < 3600) as m30_to_1h, COUNT(*) FILTER (WHERE s.session_duration_s >= 3600) as over_1h FROM (SELECT MAX(a.session_duration_s) as session_duration_s FROM analytics_visits a ${visitorWhere(p)} AND a.session_duration_s IS NOT NULL AND a.session_duration_s > 0 GROUP BY COALESCE(a.device_id, a.ip_hash), date_trunc('hour', a.created_at)) s`),
        run(p => `SELECT ROUND(AVG(a.photo_view_ms)) as avg_dwell_ms, MAX(a.photo_view_ms) as max_dwell_ms, COUNT(*) FILTER (WHERE a.photo_view_ms < 1000) as under_1s, COUNT(*) FILTER (WHERE a.photo_view_ms >= 1000 AND a.photo_view_ms < 3000) as s1_to_3s, COUNT(*) FILTER (WHERE a.photo_view_ms >= 3000 AND a.photo_view_ms < 5000) as s3_to_5s, COUNT(*) FILTER (WHERE a.photo_view_ms >= 5000 AND a.photo_view_ms < 10000) as s5_to_10s, COUNT(*) FILTER (WHERE a.photo_view_ms >= 10000 AND a.photo_view_ms < 30000) as s10_to_30s, COUNT(*) FILTER (WHERE a.photo_view_ms >= 30000) as over_30s FROM analytics_visits a ${visitorWhere(p)} AND a.photo_view_ms IS NOT NULL AND a.photo_view_ms > 0`),
        run(p => `SELECT m.id, m.file_name, m.folder_path, ROUND(AVG(a.photo_view_ms)) as avg_dwell_ms, SUM(a.photo_view_ms) as total_dwell_ms, COUNT(*) as views FROM analytics_visits a JOIN media_files m ON a.media_id = m.id ${visitorWhere(p)} AND a.photo_view_ms IS NOT NULL AND a.photo_view_ms > 0 GROUP BY m.id, m.file_name, m.folder_path ORDER BY total_dwell_ms DESC LIMIT 20`),
        run(p => `SELECT COUNT(*) as samples, ROUND(AVG(a.download_time_ms)) as avg_download_ms, MIN(a.download_time_ms) as min_download_ms, MAX(a.download_time_ms) as max_download_ms FROM analytics_visits a ${visitorWhere(p)} AND a.download_time_ms IS NOT NULL AND a.download_time_ms > 0`),
        run(p => `SELECT a.sort_mode as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.action_type IN ('page_load', 'sort_change') AND a.sort_mode IS NOT NULL GROUP BY a.sort_mode ORDER BY count DESC`),
        run(p => `SELECT a.view_mode as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.action_type IN ('page_load', 'view_mode_change') AND a.view_mode IS NOT NULL GROUP BY a.view_mode ORDER BY count DESC`),
        run(p => `SELECT f as name, COUNT(*) as count FROM analytics_visits a, unnest(a.features_used) as f ${visitorWhere(p)} AND a.features_used IS NOT NULL AND a.action_type = 'feature_interaction' GROUP BY f ORDER BY count DESC`),
        run(p => `SELECT f as folder, COUNT(*) as count FROM analytics_visits a, unnest(a.folders_visited) as f ${visitorWhere(p)} AND a.folders_visited IS NOT NULL AND a.action_type = 'folder_visit' ${descend ? `AND (f = ${p(folderPath)} OR f LIKE ${p(folderPath + '/%')})` : `AND f = ${p(folderPath)}`} GROUP BY f ORDER BY count DESC LIMIT 30`),
        run(p => `SELECT a.network_type as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.network_type IS NOT NULL GROUP BY a.network_type ORDER BY count DESC`),
        run(p => `SELECT a.screen_res as name, COUNT(*) as count FROM analytics_visits a ${visitorWhere(p)} AND a.screen_res IS NOT NULL GROUP BY a.screen_res ORDER BY count DESC LIMIT 15`),
        run(p => `SELECT ROUND(AVG(a.scroll_depth_pct)) as avg_scroll_pct, COUNT(*) FILTER (WHERE a.scroll_depth_pct <= 25) as pct_0_to_25, COUNT(*) FILTER (WHERE a.scroll_depth_pct > 25 AND a.scroll_depth_pct <= 50) as pct_25_to_50, COUNT(*) FILTER (WHERE a.scroll_depth_pct > 50 AND a.scroll_depth_pct <= 75) as pct_50_to_75, COUNT(*) FILTER (WHERE a.scroll_depth_pct > 75 AND a.scroll_depth_pct < 100) as pct_75_to_99, COUNT(*) FILTER (WHERE a.scroll_depth_pct >= 100) as pct_100 FROM analytics_visits a ${visitorWhere(p)} AND a.scroll_depth_pct IS NOT NULL AND a.scroll_depth_pct > 0`),
        run(p => `SELECT COALESCE(SUM(a.cache_bytes_saved), 0) as bytes_saved, COALESCE(SUM(a.cache_hits), 0) as hits, COALESCE(SUM(a.cache_misses), 0) as misses FROM analytics_visits a ${visitorWhere(p)} AND (a.cache_bytes_saved IS NOT NULL OR a.cache_hits IS NOT NULL)`),
        run(p => `SELECT to_char(date_trunc('day', a.created_at), 'YYYY-MM-DD') as day, COALESCE(SUM(a.cache_bytes_saved), 0) as bytes, COALESCE(SUM(a.cache_hits), 0) as hits, COALESCE(SUM(a.cache_misses), 0) as misses FROM analytics_visits a ${visitorWhereDate(p, '30')} AND (a.cache_bytes_saved IS NOT NULL OR a.cache_hits IS NOT NULL) GROUP BY day ORDER BY day`),
        run(p => `SELECT to_char(date_trunc('hour', a.created_at), 'YYYY-MM-DD HH24:00') as point, COALESCE(SUM(a.cache_bytes_saved), 0) as bytes FROM analytics_visits a ${visitorWhere(p)} AND a.cache_bytes_saved > 0 AND a.created_at > NOW() - INTERVAL '48 hours' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COALESCE(SUM(a.cache_bytes_saved), 0) as bytes FROM analytics_visits a ${visitorWhere(p)} AND a.cache_bytes_saved > 0 AND a.created_at > NOW() - INTERVAL '24 months' GROUP BY point ORDER BY point`),
        run(p => `SELECT to_char(date_trunc('month', a.created_at), 'YYYY-MM') as point, COALESCE(SUM(a.cache_bytes_saved), 0) as bytes FROM analytics_visits a ${visitorWhere(p)} AND a.cache_bytes_saved > 0 GROUP BY point ORDER BY point`)
      ]);

      const toInt = (v: any) => {
        if (v === null || v === undefined) return 0;
        const n = parseInt(v, 10);
        return Number.isNaN(n) ? 0 : n;
      };

      const cacheHitsTotal = toInt(cacheSavedStats.rows[0]?.hits);
      const cacheMissesTotal = toInt(cacheSavedStats.rows[0]?.misses);
      const cacheReqTotal = cacheHitsTotal + cacheMissesTotal;
      const cacheHitRatio = cacheReqTotal > 0 ? Math.round((cacheHitsTotal / cacheReqTotal) * 100) : 0;

      // Normalize referrers into source buckets (Direct, domain, ...) and drop spam
      const refMap = new Map<string, number>();
      for (const r of rawReferrers.rows) {
        const { name, spam } = normalizeReferrer(r.referrer, selfHost, r.path);
        if (filterSpam && spam) continue;
        refMap.set(name, (refMap.get(name) || 0) + toInt(r.count));
      }
      const topReferrers = [...refMap.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 500);

      const normBreakdown = (rows: any[]) => rows.map(r => ({ name: r.name, count: toInt(r.count) }));
      const normIPs = (rows: any[]) => rows.map(r => ({ ip: r.ip, visits: toInt(r.visits) }));

      const responsePayload = {
        filters: { filterBots, filterSpam },
        folder: { path: folderPath, includeDescendants: descend, scope, shareToken: shareOnly ? shareToken || null : null },
        availableShares: availableShares.rows.map(r => ({ share_token: r.share_token, label: r.label })),
        stats: {
          photos: { count: toInt(photosStats.rows[0].count), size: toInt(photosStats.rows[0].size) },
          videos: { count: toInt(videosStats.rows[0].count), size: toInt(videosStats.rows[0].size) },
          visits: toInt(visitsStats.rows[0].count),
          visitors: { total: toInt(visitorStats.rows[0].total), unique: toInt(visitorStats.rows[0].unique_visitors) },
          bandwidth: toInt(bandwidthTotal.rows[0].bytes),
          cacheSaved: {
            bytes: toInt(cacheSavedStats.rows[0]?.bytes_saved),
            hits: cacheHitsTotal,
            misses: cacheMissesTotal,
            hitRatio: cacheHitRatio
          },
          downloads: toInt(downloadsTotal.rows[0].count)
        },
        topShares: topShares.rows.map(r => ({ folder_path: r.folder_path, views: toInt(r.views) })),
        topMedia: topMedia.rows.map(r => ({ id: r.id, file_name: r.file_name, folder_path: r.folder_path, views: toInt(r.views) })),
        osBreakdown: normBreakdown(osStats.rows),
        browserBreakdown: normBreakdown(browserStats.rows),
        deviceBreakdown: normBreakdown(deviceStats.rows),
        timeline: timeline.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
        topIPs: await enrichIPs(topIPs.rows),
        topReferrers,
        peakHours: peakHours.rows.map(r => ({ hour: toInt(r.hour), count: toInt(r.count) })),
        bandwidthByDay: bandwidthByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
        cacheSavedByDay: cacheSavedByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes), hits: toInt(r.hits), misses: toInt(r.misses) })),
        topBandwidthMedia: topBandwidthMedia.rows.map(r => ({ id: r.id, file_name: r.file_name, folder_path: r.folder_path, bytes: toInt(r.bytes), views: toInt(r.views) })),
        topBandwidthShares: topBandwidthShares.rows.map(r => ({ label: r.label, share_token: r.share_token, bytes: toInt(r.bytes), views: toInt(r.views) })),
        popularFolders: popularFolders.rows.map(r => ({ folder_path: r.folder_path, views: toInt(r.views) })),
        shareConversion: shareConversion.rows.map(r => ({ label: r.label, share_token: r.share_token, visits: toInt(r.visits), unique_visitors: toInt(r.unique_visitors), media_views: toInt(r.media_views) })),
        blockedAttempts: {
          total: toInt(blockedStats.rows[0].count),
          recent: blockedRecent.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
          breakdown: {
            turnstile: toInt(blockedByType.rows.find(r => r.type === 'blocked_turnstile')?.count),
            rateLimit: toInt(blockedByType.rows.find(r => r.type === 'blocked_rate_limit')?.count),
            unauthorized: toInt(blockedByType.rows.find(r => r.type === 'blocked_access')?.count),
            loginLockout: toInt(blockedByType.rows.find(r => r.type === 'blocked_login_lockout')?.count),
            notFound: toInt(blockedByType.rows.find(r => r.type === 'not_found')?.count)
          },
          successfulTotal: toInt(successfulAccessStats.rows[0].count)
        },
        folderBreakdown: folderBreakdown.rows.map(r => ({ folder_path: r.folder_path, photos: toInt(r.photos), videos: toInt(r.videos) })),
        viewsByDay: viewsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
        downloadsByDay: downloadsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
        topFileDownloads: topFileDownloads.rows.map(r => ({ id: r.id, file_name: r.file_name, folder_path: r.folder_path, downloads: toInt(r.downloads) })),
        topFolderDownloads: topFolderDownloads.rows.map(r => ({ folder_path: r.folder_path, downloads: toInt(r.downloads) })),
        expiringShares: expiringShares.rows,
        timelines: {
          visits: {
            hourly: timelineHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: timeline.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
            monthly: timelineMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: timelineLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          uniqueVisitors: {
            hourly: uniqueHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: uniqueDaily.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            monthly: uniqueMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: uniqueLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          mediaViews: {
            hourly: viewsHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: viewsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
            monthly: viewsMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: viewsLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          bandwidth: {
            hourly: bwHourly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            daily: bandwidthByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
            monthly: bwMonthly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            lifetime: bwLifetime.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) }))
          },
          bandwidthSaved: {
            hourly: cacheSavedHourly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            daily: cacheSavedByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
            monthly: cacheSavedMonthly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
            lifetime: cacheSavedLifetime.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) }))
          },
          downloads: {
            hourly: downloadsHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            daily: downloadsByDay.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
            monthly: downloadsMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
            lifetime: downloadsLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
          },
          hourly: timelineHourly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
          daily: timeline.rows.map(r => ({ day: r.day, count: toInt(r.count) })),
          monthly: timelineMonthly.rows.map(r => ({ day: r.point, count: toInt(r.count) })),
          lifetime: timelineLifetime.rows.map(r => ({ day: r.point, count: toInt(r.count) }))
        },
        bandwidthTimelines: {
          hourly: bwHourly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
          daily: bandwidthByDay.rows.map(r => ({ day: r.day, bytes: toInt(r.bytes) })),
          monthly: bwMonthly.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) })),
          lifetime: bwLifetime.rows.map(r => ({ day: r.point, bytes: toInt(r.bytes) }))
        },
        technical: {
          pageLoad: {
            avgMs: toInt(pageLoadStats.rows[0]?.avg_load_ms),
            minMs: toInt(pageLoadStats.rows[0]?.min_load_ms),
            maxMs: toInt(pageLoadStats.rows[0]?.max_load_ms),
            p95Ms: toInt(pageLoadStats.rows[0]?.p95_load_ms),
            samples: toInt(pageLoadStats.rows[0]?.samples),
            distribution: [
              { name: '< 200ms', count: toInt(pageLoadStats.rows[0]?.under_200ms) },
              { name: '200ms - 500ms', count: toInt(pageLoadStats.rows[0]?.ms200_to_500) },
              { name: '500ms - 1s', count: toInt(pageLoadStats.rows[0]?.ms500_to_1s) },
              { name: '1s - 2s', count: toInt(pageLoadStats.rows[0]?.s1_to_2s) },
              { name: '2s - 5s', count: toInt(pageLoadStats.rows[0]?.s2_to_5s) },
              { name: '> 5s', count: toInt(pageLoadStats.rows[0]?.over_5s) }
            ]
          },
          sessionTime: {
            avgSeconds: toInt(sessionStats.rows[0]?.avg_session_s),
            maxSeconds: toInt(sessionStats.rows[0]?.max_session_s),
            distribution: [
              { name: '< 30s', count: toInt(sessionStats.rows[0]?.under_30s) },
              { name: '30s - 3m', count: toInt(sessionStats.rows[0]?.s30_to_3m) },
              { name: '3m - 10m', count: toInt(sessionStats.rows[0]?.m3_to_10m) },
              { name: '10m - 15m', count: toInt(sessionStats.rows[0]?.m10_to_15m) },
              { name: '15m - 30m', count: toInt(sessionStats.rows[0]?.m15_to_30m) },
              { name: '30m - 1h', count: toInt(sessionStats.rows[0]?.m30_to_1h) },
              { name: '> 1h', count: toInt(sessionStats.rows[0]?.over_1h) }
            ]
          },
          photoDwell: {
            avgMs: toInt(dwellStats.rows[0]?.avg_dwell_ms),
            maxMs: toInt(dwellStats.rows[0]?.max_dwell_ms),
            distribution: [
              { name: '< 1s', count: toInt(dwellStats.rows[0]?.under_1s) },
              { name: '1s - 3s', count: toInt(dwellStats.rows[0]?.s1_to_3s) },
              { name: '3s - 5s', count: toInt(dwellStats.rows[0]?.s3_to_5s) },
              { name: '5s - 10s', count: toInt(dwellStats.rows[0]?.s5_to_10s) },
              { name: '10s - 30s', count: toInt(dwellStats.rows[0]?.s10_to_30s) },
              { name: '> 30s', count: toInt(dwellStats.rows[0]?.over_30s) }
            ],
            topMedia: topDwellMedia.rows.map(r => ({
              id: r.id,
              file_name: r.file_name,
              folder_path: r.folder_path,
              avg_dwell_s: Number((toInt(r.avg_dwell_ms) / 1000).toFixed(1)),
              total_dwell_s: Math.round(toInt(r.total_dwell_ms) / 1000),
              views: toInt(r.views)
            }))
          },
          downloads: {
            avgDownloadMs: toInt(downloadPerfStats.rows[0]?.avg_download_ms),
            minDownloadMs: toInt(downloadPerfStats.rows[0]?.min_download_ms),
            maxDownloadMs: toInt(downloadPerfStats.rows[0]?.max_download_ms),
            samples: toInt(downloadPerfStats.rows[0]?.samples)
          },
          sortModes: sortStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          viewModes: viewStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          featuresUsed: featureStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          foldersVisited: foldersVisitedStats.rows.map(r => ({ folder: r.folder, count: toInt(r.count) })),
          networkBreakdown: networkStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          screenResolutions: screenStats.rows.map(r => ({ name: r.name, count: toInt(r.count) })),
          avgScrollDepth: toInt(scrollStats.rows[0]?.avg_scroll_pct),
          scrollDepth: {
            avgPct: toInt(scrollStats.rows[0]?.avg_scroll_pct),
            distribution: [
              { name: '0% - 25%', count: toInt(scrollStats.rows[0]?.pct_0_to_25) },
              { name: '25% - 50%', count: toInt(scrollStats.rows[0]?.pct_25_to_50) },
              { name: '50% - 75%', count: toInt(scrollStats.rows[0]?.pct_50_to_75) },
              { name: '75% - 99%', count: toInt(scrollStats.rows[0]?.pct_75_to_99) },
              { name: '100% (Reached Bottom)', count: toInt(scrollStats.rows[0]?.pct_100) }
            ]
          },
          cacheEfficiency: {
            bytesSaved: toInt(cacheSavedStats.rows[0]?.bytes_saved),
            hits: cacheHitsTotal,
            misses: cacheMissesTotal,
            hitRatio: cacheHitRatio
          }
        }
      };

      redis.set(cacheKey, JSON.stringify(responsePayload), 'EX', 600).catch(() => {});
      return reply.send(responsePayload);
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  // Lightweight endpoint for dashboard alerts (avoids loading full analytics)
  fastify.get('/api/admin/expiring-shares', async (request, reply) => {
    try {
      const { rows } = await query(`
        SELECT s.share_token, s.folder_path, s.media_id, s.expires_at, u.email as creator_email
        FROM shared_folders s
        LEFT JOIN users u ON s.created_by = u.id
        WHERE s.is_active = true AND s.expires_at IS NOT NULL AND s.expires_at < NOW() + INTERVAL '7 days'
        ORDER BY s.expires_at ASC
      `);
      return reply.send({ shares: rows });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  // Lockdown Mode Management
  fastify.get('/api/admin/shares/lockdown', async (request, reply) => {
    try {
      const lockdown = await isShareLockdownActive();
      return reply.send({ lockdown });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.post('/api/admin/shares/lockdown', async (request, reply) => {
    try {
      const { lockdown } = (request.body || {}) as { lockdown?: boolean };
      const updated = await setShareLockdown(Boolean(lockdown));
      await query(
        `INSERT INTO system_logs (level, message, user_id, ip_address, meta)
         VALUES ('warn', $1, $2, $3, $4::jsonb)`,
        [
          `System share lockdown ${updated ? 'ACTIVATED' : 'DEACTIVATED'}`,
          request.user?.id || null,
          request.ip,
          JSON.stringify({ lockdown: updated, timestamp: new Date().toISOString() })
        ]
      );
      return reply.send({ success: true, lockdown: updated });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  // Access Requests Management for Admin
  fastify.get('/api/admin/shares/requests', async (request, reply) => {
    try {
      const { q, status } = (request.query || {}) as { q?: string; status?: string };
      let sql = `
        SELECT r.*, 
               s.is_active as share_is_active, 
               s.expires_at as share_expires_at, 
               s.folder_path as share_folder_path,
               s.media_id,
               s.person_id,
               m.file_name as media_file_name,
               p.name as person_name,
               u.email as creator_email,
               u.name as creator_name
        FROM share_access_requests r
        LEFT JOIN shared_folders s ON r.share_token = s.share_token
        LEFT JOIN media_files m ON s.media_id = m.id
        LEFT JOIN people p ON s.person_id = p.id
        LEFT JOIN users u ON s.created_by = u.id
      `;
      const params: any[] = [];
      const whereClauses: string[] = [];
      
      if (status && status !== 'all') {
        params.push(status);
        whereClauses.push(`r.status = $${params.length}`);
      }
      
      if (q && q.trim()) {
        params.push(`%${q.trim()}%`);
        const pIdx = params.length;
        whereClauses.push(`(r.name ILIKE $${pIdx} OR r.email ILIKE $${pIdx} OR r.folder_path ILIKE $${pIdx} OR r.note ILIKE $${pIdx} OR r.share_token ILIKE $${pIdx} OR m.file_name ILIKE $${pIdx} OR p.name ILIKE $${pIdx})`);
      }
      
      if (whereClauses.length > 0) {
        sql += ` WHERE ` + whereClauses.join(' AND ');
      }
      
      sql += ` ORDER BY r.created_at DESC`;
      const { rows } = await query(sql, params);
      return reply.send({ requests: rows });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.delete('/api/admin/shares/requests/:id', async (request, reply) => {
    const { id } = request.params as any;
    try {
      await query('DELETE FROM share_access_requests WHERE id = $1', [id]);
      return reply.send({ success: true });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  // Active Shares Management
  fastify.get('/api/admin/shares', async (request, reply) => {
    try {
      const { q } = (request.query || {}) as { q?: string };
      let sql = `
        SELECT s.id, s.folder_path, s.media_id, s.person_id, s.share_token, s.allow_download,
               s.allow_download_images, s.allow_download_folder, s.watermark_enabled,
               s.watermark_template_id, s.strip_gps_on_download, s.is_active, s.expires_at,
               s.created_by, s.created_at, s.allow_favorites, s.allow_filter_favorites, s.only_favorites,
               (s.password_hash IS NOT NULL) as has_password,
               s.label,
               u.email as creator_email,
               u.name as creator_name,
               m.file_name as media_file_name,
               p.name as person_name,
               (SELECT COUNT(*) FROM media_analytics a WHERE a.share_token = s.share_token AND a.action_type = 'view_shared_link') as views,
               (SELECT COUNT(*) FROM media_analytics a WHERE a.share_token = s.share_token AND a.action_type = 'download_shared_link') as downloads
        FROM shared_folders s
        LEFT JOIN users u ON s.created_by = u.id
        LEFT JOIN media_files m ON s.media_id = m.id
        LEFT JOIN people p ON s.person_id = p.id
      `;
      const params: any[] = [];
      if (q && q.trim()) {
        const term = `%${q.trim()}%`;
        params.push(term);
        sql += `
          WHERE s.share_token ILIKE $1 
             OR s.folder_path ILIKE $1 
             OR s.label ILIKE $1
             OR m.file_name ILIKE $1 
             OR p.name ILIKE $1 
             OR u.name ILIKE $1 
             OR u.email ILIKE $1
        `;
      }
      sql += ` ORDER BY s.created_at DESC`;
      const { rows } = await query(sql, params);
      return reply.send({ shares: rows });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.post('/api/admin/shares', async (request, reply) => {
    try {
      const { folderPath, mediaId, personId, allowDownloadImages, allowDownloadFolder, watermarkEnabled, watermarkTemplateId, expiresAt, allowFavorites, allowFilterFavorites, onlyFavorites, password, label, created_at, createdAt } = (request.body || {}) as any;
      if (!folderPath && !mediaId && !personId) {
        return reply.status(400).send({ error: 'Missing folderPath, mediaId, or personId' });
      }
      const crypto = await import('crypto');
      const shareToken = crypto.randomBytes(6).toString('base64url');
      const isWatermarked = watermarkEnabled ?? Boolean(watermarkTemplateId);
      let passwordHash: string | null = null;
      if (password && typeof password === 'string' && password.trim()) {
        passwordHash = await bcrypt.hash(password.trim(), 10);
      }
      await query(`
        INSERT INTO shared_folders (folder_path, media_id, person_id, share_token, allow_download_images, allow_download_folder, watermark_enabled, watermark_template_id, expires_at, created_by, allow_favorites, allow_filter_favorites, only_favorites, password_hash, label, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, COALESCE($16::timestamptz, NOW()))
      `, [folderPath || null, mediaId || null, personId || null, shareToken, allowDownloadImages ?? false, allowDownloadFolder ?? false, isWatermarked, watermarkTemplateId || null, expiresAt || null, request.user!.id, allowFavorites ?? false, allowFilterFavorites ?? false, onlyFavorites ?? false, passwordHash, label ? String(label).trim() : null, created_at || createdAt || null]);
      return reply.send({ success: true, shareToken });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.put('/api/admin/shares/:token', async (request, reply) => {
    const { token } = request.params as any;
    const { is_active, expires_at, allow_download_images, allow_download_folder, watermark_enabled, watermark_template_id, allow_favorites, allow_filter_favorites, only_favorites, onlyFavorites, password, remove_password, label, created_at, createdAt } = request.body as any;
    try {
      let passwordUpdateClause = '';
      const finalOnlyFavs = only_favorites !== undefined ? only_favorites : onlyFavorites;
      const params: any[] = [is_active, expires_at, allow_download_images, allow_download_folder, watermark_enabled, watermark_template_id, allow_favorites, allow_filter_favorites, finalOnlyFavs];
      let pIdx = 10;
      if (remove_password === true || password === null) {
        passwordUpdateClause = ', password_hash = NULL';
      } else if (typeof password === 'string' && password.trim()) {
        const hash = await bcrypt.hash(password.trim(), 10);
        passwordUpdateClause = `, password_hash = $${pIdx++}`;
        params.push(hash);
      }
      let extraClause = '';
      if (label !== undefined) {
        extraClause += `, label = $${pIdx++}`;
        params.push(label ? String(label).trim() : null);
      }
      const newCreatedAt = created_at || createdAt;
      if (newCreatedAt !== undefined) {
        extraClause += `, created_at = $${pIdx++}`;
        params.push(newCreatedAt ? new Date(newCreatedAt).toISOString() : new Date().toISOString());
      }
      params.push(token);
      await query(`
        UPDATE shared_folders 
        SET is_active = COALESCE($1, is_active),
            expires_at = $2,
            allow_download_images = COALESCE($3, allow_download_images),
            allow_download_folder = COALESCE($4, allow_download_folder),
            watermark_enabled = COALESCE($5, watermark_enabled),
            watermark_template_id = COALESCE($6, watermark_template_id),
            allow_favorites = COALESCE($7, allow_favorites),
            allow_filter_favorites = COALESCE($8, allow_filter_favorites),
            only_favorites = COALESCE($9, only_favorites)
            ${passwordUpdateClause}
            ${extraClause}
        WHERE share_token = $${pIdx}
      `, params);
      const { invalidateShareCache } = await import('../../utils/auth');
      invalidateShareCache(token);
      return reply.send({ success: true });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.delete('/api/admin/shares/:token', async (request, reply) => {
    const { token } = request.params as any;
    try {
      await query('DELETE FROM shared_folders WHERE share_token = $1', [token]);
      return reply.send({ success: true });
    } catch (e: any) {
      request.log.error(e);
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.post('/api/admin/faces/merge', async (request, reply) => {
    const body = (request.body || {}) as any;
    const targetPersonId = body.targetPersonId;
    const sourcePersonIds = Array.isArray(body.sourcePersonIds) 
      ? body.sourcePersonIds 
      : (body.sourcePersonId ? [body.sourcePersonId] : []);

    if (!targetPersonId || !sourcePersonIds.length) {
      return reply.status(400).send({ error: 'Missing target or source person IDs' });
    }
    
    try {
      await query(
        `UPDATE face_embeddings SET person_id = $1 WHERE person_id = ANY($2)`,
        [targetPersonId, sourcePersonIds]
      );
      await query(`
        UPDATE people 
        SET face_count = (SELECT COUNT(*)::int FROM face_embeddings WHERE person_id = $1),
            updated_at = NOW()
        WHERE id = $1
      `, [targetPersonId]);
      await query(`DELETE FROM people WHERE id = ANY($1)`, [sourcePersonIds]);
      try {
        await deleteKeysByPattern('faces:list:*');
      } catch {}
      
      return reply.send({ success: true, message: `Merged ${sourcePersonIds.length} face clusters into ${targetPersonId}` });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  // ---------------- Database Backup ----------------

  fastify.get('/api/admin/backups', async (request, reply) => {
    try {
      const { listBackups, getBackupSettings, getLastBackupAt } = await import('../backup/backup.service');
      const [backups, settings, lastRun] = await Promise.all([listBackups(), getBackupSettings(), getLastBackupAt()]);
      return reply.send({ backups, settings, lastRunAt: lastRun });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.put('/api/admin/backups/settings', async (request, reply) => {
    const body = request.body as any;
    const updates = [];
    if (body.enabled !== undefined) updates.push({ k: 'backup_enabled', v: Boolean(body.enabled) });
    if (body.schedule !== undefined) {
      const s = body.schedule || {};
      updates.push({
        k: 'backup_schedule',
        v: {
          type: s.type === 'off' ? 'off' : 'daily',
          hour: Math.max(0, Math.min(23, parseInt(s.hour, 10) || 0)),
          minute: Math.max(0, Math.min(59, parseInt(s.minute, 10) || 0))
        }
      });
    }
    if (body.keepDays !== undefined) updates.push({ k: 'backup_keep_days', v: Math.max(0, parseInt(body.keepDays, 10) || 0) });
    if (body.keepWeeks !== undefined) updates.push({ k: 'backup_keep_weeks', v: Math.max(0, parseInt(body.keepWeeks, 10) || 0) });
    if (body.keepMonths !== undefined) updates.push({ k: 'backup_keep_months', v: Math.max(0, parseInt(body.keepMonths, 10) || 0) });

    for (const u of updates) {
      await query(
        'INSERT INTO admin_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()',
        [u.k, JSON.stringify(u.v)]
      );
    }
    logAudit('info', 'Backup settings updated', (request as any).user?.id, request.ip);
    return reply.send({ success: true });
  });

  fastify.post('/api/admin/backups/run', async (request, reply) => {
    try {
      const { runBackup } = await import('../backup/backup.service');
      const result = await runBackup();
      logAudit('info', 'Manual database backup triggered', (request as any).user?.id, request.ip);
      return reply.send({ success: true, ...result });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.get('/api/admin/backups/download', async (request, reply) => {
    const { tier, name } = request.query as any;
    try {
      const { resolveBackupPath } = await import('../backup/backup.service');
      const full = resolveBackupPath(String(tier || ''), String(name || ''));
      if (!full) return reply.status(404).send({ error: 'Backup not found' });
      const stream = fs.createReadStream(full);
      return reply.header('Content-Type', 'application/gzip')
        .header('Content-Disposition', `attachment; filename="${path.basename(full)}"`)
        .send(stream);
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.post('/api/admin/backups/restore', async (request, reply) => {
    const { tier, name } = request.body as any;
    try {
      const { restoreBackup } = await import('../backup/backup.service');
      await restoreBackup(String(tier || ''), String(name || ''));
      logAudit('warning', `Database restored from backup: ${name}`, (request as any).user?.id, request.ip);
      return reply.send({ success: true });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  fastify.delete('/api/admin/backups', async (request, reply) => {
    const { tier, name } = request.query as any;
    try {
      const { resolveBackupPath } = await import('../backup/backup.service');
      const full = resolveBackupPath(String(tier || ''), String(name || ''));
      if (!full) return reply.status(404).send({ error: 'Backup not found' });
      await fs.promises.unlink(full);
      logAudit('warning', `Database backup deleted: ${name}`, (request as any).user?.id, request.ip);
      return reply.send({ success: true });
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

}
