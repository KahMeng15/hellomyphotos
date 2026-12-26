import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { FastUpService, StagingOnlySessionError, resolveClientIp } from '../staging/fastup.service';
import { StagingService, sanitizeSessionId } from '../staging/staging.service';
import { query } from '../../config/db';
import { requireAuth } from '../../utils/auth';
import { getClientIp } from '../../utils/getIp';
import { getLockoutStatus, recordFailedAttempt, clearLockout } from '../../utils/lockout';
import { AnalyticsService } from '../analytics/analytics.service';

export async function fastupRoutes(fastify: FastifyInstance) {
  /**
   * GET /api/staging/ping
   * Unauthenticated lightweight ping endpoint to test server reachability.
   * Does not leak internal system architecture details to unauthenticated scanners.
   */
  fastify.get('/api/staging/ping', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ status: 'ok', timestamp: new Date().toISOString() });
  });

  /**
   * POST /api/staging/otp/claim
   * Public endpoint called by FastUp Android app with a 6-digit code.
   * Exchanges OTP for persistent photographer token and predefined settings.
   * Protected with the global login lockout policy to prevent brute-forcing.
   */
  fastify.post('/api/staging/otp/claim', async (request: FastifyRequest, reply: FastifyReply) => {
    const verifiedIp = getClientIp(request);
    const lockoutKey = `login_attempts:fastup_otp:${verifiedIp}`;
    const lockout = await getLockoutStatus(lockoutKey);

    if (lockout.isLockedOut) {
      AnalyticsService.logVisit({
        actionType: 'blocked_login_lockout',
        ip: verifiedIp,
        userAgent: request.headers['user-agent'] as string | undefined,
        path: request.url,
        metadata: { reason: 'otp_locked_out', remainingMinutes: lockout.remainingMinutes }
      });
      return reply.status(429).send({
        error: `Too many failed OTP attempts. Please try again in ${lockout.remainingMinutes} minute(s).`
      });
    }

    const { otp, clientIp: explicitIp } = (request.body as any) || {};
    if (!otp) {
      return reply.status(400).send({ error: 'Missing 6-digit OTP code' });
    }

    try {
      const clientIp = resolveClientIp(request, explicitIp);
      const claimed = await FastUpService.claimOtp(String(otp), clientIp);
      // Clear lockout attempts on successful claim
      await clearLockout(lockoutKey);
      return reply.send(claimed);
    } catch (err: any) {
      const record = await recordFailedAttempt(lockout);
      if (record.isLockedOut) {
        AnalyticsService.logVisit({
          actionType: 'blocked_login_lockout',
          ip: verifiedIp,
          userAgent: request.headers['user-agent'] as string | undefined,
          path: request.url,
          metadata: { reason: 'otp_max_tries_exceeded', maxTries: lockout.maxTries }
        });
        return reply.status(429).send({
          error: `Too many failed OTP attempts. Please try again in ${record.remainingMinutes} minute(s).`
        });
      }

      AnalyticsService.logVisit({
        actionType: 'blocked_access',
        ip: verifiedIp,
        userAgent: request.headers['user-agent'] as string | undefined,
        path: request.url,
        metadata: { context: 'otp_claim_failed', attempts: (lockout.attempts || 0) + 1, remainingTries: record.remainingTries }
      });

      return reply.status(400).send({
        error: err.message || 'Failed to claim OTP',
        remainingTries: record.remainingTries
      });
    }
  });

  /**
   * Admin routes below — require authentication and non-viewer role.
   */
  fastify.register(async (adminScope) => {
    adminScope.addHook('onRequest', requireAuth);
    adminScope.addHook('onRequest', async (request, reply) => {
      if (reply.sent) return;
      if (request.user?.role === 'viewer') {
        return reply.status(403).send({ error: 'Forbidden: Viewers cannot manage FastUp tethering' });
      }
    });

    /**
     * POST /api/admin/fastup/otp
     * Generate 6-digit OTP code with scope and predefined settings for FastUp.
     */
    adminScope.post('/api/admin/fastup/otp', async (request: FastifyRequest, reply: FastifyReply) => {
      const body = (request.body as any) || {};
      const { photographerName, folderPath, scopes, validityHours, settings } = body;

      if (!folderPath || !photographerName) {
        return reply.status(400).send({ error: 'Folder path and photographer name are required' });
      }

      try {
        const result = await FastUpService.createOtp({
          photographerName,
          folderPath,
          scopes: Array.isArray(scopes) ? scopes : (scopes ? [String(scopes)] : undefined),
          validityHours: validityHours ? Number(validityHours) : 24,
          settings,
          userId: request.user?.id
        });
        return reply.send(result);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * GET /api/admin/fastup/tokens
     * List all photographer tokens and their live status.
     */
    adminScope.get('/api/admin/fastup/tokens', async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tokens = await FastUpService.listTokens();
        return reply.send(tokens);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * DELETE /api/admin/fastup/tokens/:id
     * Revoke / delete a photographer token (by UUID or token string).
     */
    adminScope.delete<{ Params: { id: string } }>('/api/admin/fastup/tokens/:id', async (request, reply) => {
      const { id } = request.params;
      try {
        const revoked = await FastUpService.revokeToken(id);
        if (!revoked) {
          return reply.status(404).send({ error: 'Photographer session not found or already deleted' });
        }
        return reply.send({ success: true });
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * PATCH /api/admin/fastup/tokens/:id/toggle-active
     * Disable or enable an OTP photographer session.
     */
    adminScope.patch<{ Params: { id: string }; Body: { isActive?: boolean } }>('/api/admin/fastup/tokens/:id/toggle-active', async (request, reply) => {
      const { id } = request.params;
      const { isActive } = (request.body as any) || {};
      try {
        const result = await FastUpService.toggleTokenActive(id, isActive);
        return reply.send(result);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/tokens/:id/refresh-otp
     * Generate a new 6-digit OTP code for an existing photographer session.
     */
    adminScope.post<{ Params: { id: string }; Body: { validityHours?: number } }>('/api/admin/fastup/tokens/:id/refresh-otp', async (request, reply) => {
      const { id } = request.params;
      const { validityHours } = (request.body as any) || {};
      try {
        const result = await FastUpService.refreshOtp(id, validityHours ? Number(validityHours) : 24);
        return reply.send(result);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * PUT /api/admin/fastup/tokens/:id
     * Edit photographer session settings, name, or folder path.
     */
    adminScope.put<{ Params: { id: string } }>('/api/admin/fastup/tokens/:id', async (request, reply) => {
      const { id } = request.params;
      const body = (request.body as any) || {};
      try {
        const result = await FastUpService.updateToken(id, {
          photographerName: body.photographerName,
          folderPath: body.folderPath,
          scopes: Array.isArray(body.scopes) ? body.scopes : (body.scopes ? [String(body.scopes)] : undefined),
          settings: body.settings,
          validityHours: body.validityHours ? Number(body.validityHours) : undefined
        });
        return reply.send(result);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * GET /api/admin/fastup/folders
     * Returns all available folders across permanent media library and staging.
     */
    adminScope.get('/api/admin/fastup/folders', async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const folders = await StagingService.listFolders();
        return reply.send({ success: true, folders });
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * GET /api/admin/fastup/stats
     * Get storage disk usage, upload counts, and queue processing stats.
     * Query param: sessionId (optional filter for single session stats)
     */
    adminScope.get('/api/admin/fastup/stats', async (request: FastifyRequest, reply: FastifyReply) => {
      const { sessionId } = (request.query as any) || {};
      try {
        const stats = await FastUpService.getStats(sessionId ? String(sessionId).trim() : undefined);
        return reply.send(stats);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/retry-failed
     * Retry failed jobs in the staging pipeline.
     */
    adminScope.post('/api/admin/fastup/retry-failed', async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const res = await FastUpService.retryFailedJobs();
        return reply.send(res);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * GET /api/admin/fastup/reconcile
     * Reconcile staging photos with media volume photos via EXIF metadata.
     * Query params: sessionId, mediaFolder (optional, defaults to sessionId)
     */
    adminScope.get('/api/admin/fastup/reconcile', async (request: FastifyRequest, reply: FastifyReply) => {
      const query = (request.query as any) || {};
      const sessionId = query.sessionId || query.session_id;
      const mediaFolder = query.mediaFolder || query.media_folder || sessionId;

      if (!sessionId) {
        return reply.status(400).send({ error: 'sessionId query parameter is required' });
      }

      try {
        const reconcile = await FastUpService.reconcileSession(sessionId, mediaFolder);
        return reply.send(reconcile);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/backfill-staging-exif
     * Re-extracts EXIF (dateTimeOriginal/model/timestamp) for staged rows that
     * were ingested before EXIF extraction was fixed, then optionally reconciles.
     * Body: { sessionId, reconcile?: boolean }
     */
    adminScope.post('/api/admin/fastup/backfill-staging-exif', async (request: FastifyRequest, reply: FastifyReply) => {
      const { sessionId, reconcile } = (request.body as any) || {};
      if (!sessionId) {
        return reply.status(400).send({ error: 'sessionId is required' });
      }

      try {
        const safeSessionId = sanitizeSessionId(String(sessionId));
        if (!safeSessionId) {
          return reply.status(400).send({ error: 'Invalid sessionId' });
        }

        const rowsRes = await query(
          `SELECT id, folder_path, file_name, mime_type FROM media_files
           WHERE (folder_path = $1 OR folder_path LIKE $2) AND is_staged = true
             AND (exif_json IS NULL OR exif_json->>'dateTimeOriginal' IS NULL)`,
          [safeSessionId, `${safeSessionId}/%`]
        );

        const { MetadataService } = await import('../media/metadata.service');
        const { STAGING_ROOT } = await import('../../utils/mediaPath');
        const path = await import('path');
        const fs = await import('fs');

        let updated = 0;
        let filesMissing = 0;
        let stillNoExif = 0;
        const errors: string[] = [];

        for (const row of rowsRes.rows) {
          // Staging files live directly under STAGING_ROOT/<session>/<file>;
          // nested rows (folder_path like "<session>/x") may not exist on disk.
          const relative = row.folder_path === safeSessionId
            ? row.file_name
            : row.folder_path.slice(safeSessionId.length + 1) + '/' + row.file_name;
          const fullPath = path.join(STAGING_ROOT, relative);

          if (!fs.existsSync(fullPath)) {
            filesMissing++;
            continue;
          }

          try {
            const metadata = await MetadataService.extractMetadata(row.id, fullPath, row.mime_type || undefined);
            const hasTs = metadata?.exifJson?.dateTimeOriginal || metadata?.exifJson?.timestamp;
            if (metadata?.exifJson && hasTs) {
              await query(`UPDATE media_files SET exif_json = $1 WHERE id = $2`, [JSON.stringify(metadata.exifJson), row.id]);
              updated++;
            } else {
              stillNoExif++;
            }
          } catch (err: any) {
            errors.push(`${row.file_name}: ${err.message}`);
          }
        }

        let reconcileResult = null;
        if (reconcile) {
          reconcileResult = await FastUpService.reconcileSession(safeSessionId);
        }

        return reply.send({
          sessionId: safeSessionId,
          candidates: rowsRes.rows.length,
          updated,
          filesMissing,
          stillNoExif,
          errors: errors.slice(0, 20),
          reconcileResult
        });
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/relink
     * Relink staging folder to a different media folder, adopting shares, settings, and covers.
     */
    adminScope.post('/api/admin/fastup/relink', async (request: FastifyRequest, reply: FastifyReply) => {
      const { sourceStagingPath, targetMediaPath } = (request.body as any) || {};
      if (!sourceStagingPath || !targetMediaPath) {
        return reply.status(400).send({ error: 'sourceStagingPath and targetMediaPath are required' });
      }

      try {
        const res = await FastUpService.relinkFolder(sourceStagingPath, targetMediaPath);
        return reply.send(res);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/sessions/:sessionId/hide
     * Manually toggle visibility of live staging photos in HelloMyPhotos.
     */
    adminScope.post<{ Params: { sessionId: string } }>('/api/admin/fastup/sessions/:sessionId/hide', async (request, reply) => {
      const { sessionId } = request.params;
      const { hide } = (request.body as any) || {};

      try {
        const res = await FastUpService.toggleHideStaging(sessionId, Boolean(hide));
        return reply.send(res);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/sessions/:sessionId/purge
     * Starts an async purge job; poll GET .../purge/progress for progress.
     */
    adminScope.post<{ Params: { sessionId: string }; Body: { force?: boolean } }>('/api/admin/fastup/sessions/:sessionId/purge', async (request, reply) => {
      const { sessionId } = request.params;
      try {
        const res = await FastUpService.startPurgeStaging(sessionId, { force: request.body?.force === true });
        return reply.send(res);
      } catch (err: any) {
        if (err instanceof StagingOnlySessionError) {
          return reply.status(409).send({ error: err.message, stagingOnlyCount: err.stagingOnlyCount, requiresForce: true });
        }
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * GET /api/admin/fastup/sessions/:sessionId/purge/progress
     * Poll purge job progress for the UI progress bar.
     */
    adminScope.get<{ Params: { sessionId: string } }>('/api/admin/fastup/sessions/:sessionId/purge/progress', async (request, reply) => {
      const { sessionId } = request.params;
      try {
        const progress = FastUpService.getPurgeProgress(sessionId);
        if (!progress) {
          return reply.status(404).send({ error: 'No purge job found for this session' });
        }
        return reply.send(progress);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    });

    /**
     * POST /api/admin/fastup/cache/sweep-orphans
     * Sweeps orphaned thumbnail/preview cache files (files whose media id no
     * longer exists — usually from a purge interrupted by a backend restart).
     * Pass { dryRun: true } to count without deleting.
     */
    adminScope.post<{ Body: { dryRun?: boolean } }>('/api/admin/fastup/cache/sweep-orphans', async (request, reply) => {
      try {
        const res = await FastUpService.sweepOrphanedCache({ dryRun: request.body?.dryRun === true });
        return reply.send(res);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * GET /api/admin/fastup/notice
     * Get live staging disclaimer notice configuration.
     */
    adminScope.get('/api/admin/fastup/notice', async (_request, reply) => {
      try {
        const notice = await FastUpService.getStagingNotice();
        return reply.send(notice);
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });

    /**
     * PUT /api/admin/fastup/notice
     * Update live staging disclaimer notice configuration.
     */
    adminScope.put('/api/admin/fastup/notice', async (request: FastifyRequest, reply: FastifyReply) => {
      const body = (request.body as any) || {};
      try {
        const notice = await FastUpService.updateStagingNotice(body);
        return reply.send({ success: true, notice });
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    });
  });
}
