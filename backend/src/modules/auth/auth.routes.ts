import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../../config/db';
import { redis } from '../../config/redis';
import { logger } from '../../utils/logger';
import { requireAuth, JWT_SECRET } from '../../utils/auth';
import { getClientIp } from '../../utils/getIp';
import { AnalyticsService } from '../analytics/analytics.service';

import { getAppUrl } from '../../utils/appUrl';

const cookieDomain = (() => {
  const info = getAppUrl();
  if (info.hostname !== 'localhost' && info.hostname !== '127.0.0.1') {
    return info.hostname;
  }
  return undefined;
})();

/**
 * The cookie's domain attribute only makes sense when the browser is talking
 * to the configured host. When the app is also reachable via another domain
 * (ALLOWED_ORIGINS), a pinned domain would make the browser reject the cookie
 * there — fall back to a host-only cookie instead.
 */
function effectiveCookieDomain(request: FastifyRequest): string | undefined {
  if (!cookieDomain) return undefined;
  try {
    const referer = request.headers.referer || request.headers.origin;
    if (referer && new URL(String(referer)).hostname === cookieDomain) return cookieDomain;
  } catch {}
  return undefined;
}

export async function authRoutes(fastify: FastifyInstance) {
  fastify.post('/login', async (request: FastifyRequest, reply: FastifyReply) => {
    const { email, password, 'cf-turnstile-response': turnstileToken } = request.body as any;

    if (!email || !password) {
      return reply.status(400).send({ error: 'Email and password required' });
    }

    const ip = getClientIp(request);

    if (process.env.TURNSTILE_SECRET) {
      if (!turnstileToken) {
        AnalyticsService.logVisit({
          actionType: 'blocked_turnstile',
          ip,
          userAgent: request.headers['user-agent'] as string | undefined,
          path: request.url,
          metadata: { context: 'login', reason: 'missing_token' }
        });
        return reply.status(400).send({ error: 'Security verification missing. Please try again.' });
      }
      try {
        const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            secret: process.env.TURNSTILE_SECRET,
            response: turnstileToken,
            remoteip: ip,
          }),
        });
        if (!r.ok) throw new Error(`siteverify ${r.status}`);
        const result = await r.json();
        if (!result.success) {
          AnalyticsService.logVisit({
            actionType: 'blocked_turnstile',
            ip,
            userAgent: request.headers['user-agent'] as string | undefined,
            path: request.url,
            metadata: { context: 'login', reason: 'verification_failed', errorCodes: result['error-codes'] }
          });
          logger.warn(`Turnstile verification failed for ${email}`);
          return reply.status(403).send({ error: 'Security verification failed' });
        }
      } catch (err: any) {
        AnalyticsService.logVisit({
          actionType: 'blocked_turnstile',
          ip,
          userAgent: request.headers['user-agent'] as string | undefined,
          path: request.url,
          metadata: { context: 'login', reason: 'siteverify_error', message: err.message }
        });
        logger.error('Turnstile verification error', err);
        return reply.status(403).send({ error: 'Security verification error' });
      }
    }

    const redisKey = `login_attempts:${ip}`;

    // Read settings from DB
    const { rows: settingsRows } = await pool.query(`SELECT key, value FROM admin_settings WHERE key IN ('auth_max_login_tries', 'auth_timeout_minutes', 'auth_double_timeout')`);
    let maxTries = 5;
    let timeoutMinutes = 15;
    let doubleTimeout = true;
    for (const r of settingsRows) {
      if (r.key === 'auth_max_login_tries') maxTries = Number(r.value) || 5;
      if (r.key === 'auth_timeout_minutes') timeoutMinutes = Number(r.value) || 15;
      if (r.key === 'auth_double_timeout') doubleTimeout = typeof r.value === 'string' ? r.value === 'true' : Boolean(r.value);
    }

    const attemptsData = await redis.get(redisKey);
    let attempts = 0;
    let currentPenalty = timeoutMinutes * 60; // in seconds
    let blockedUntil = 0;

    if (attemptsData) {
      const parsed = JSON.parse(attemptsData);
      attempts = parsed.attempts || 0;
      currentPenalty = parsed.currentPenalty || (timeoutMinutes * 60);
      blockedUntil = parsed.blockedUntil || 0;

      if (Date.now() < blockedUntil) {
        AnalyticsService.logVisit({
          actionType: 'blocked_login_lockout',
          ip,
          userAgent: request.headers['user-agent'] as string | undefined,
          path: request.url,
          metadata: { email, reason: 'locked_out' }
        });
        const remainingMinutes = Math.ceil((blockedUntil - Date.now()) / 60000);
        return reply.status(429).send({ error: `Too many failed attempts. Please try again in ${remainingMinutes} minute(s).` });
      }
    }

    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    let isMatch = false;
    let user = null;

    if (rows.length > 0) {
      user = rows[0];
      isMatch = await bcrypt.compare(password, user.password_hash);
    }

    if (!isMatch || !user) {
      attempts += 1;
      let newBlockedUntil = 0;
      let newPenalty = currentPenalty;
      
      if (attempts >= maxTries) {
        newBlockedUntil = Date.now() + (newPenalty * 1000);
        if (doubleTimeout) {
          newPenalty = newPenalty * 2;
        }
        attempts = 0;
        AnalyticsService.logVisit({
          actionType: 'blocked_login_lockout',
          ip,
          userAgent: request.headers['user-agent'] as string | undefined,
          path: request.url,
          metadata: { email, reason: 'max_tries_exceeded', maxTries, penaltySeconds: newPenalty }
        });
      } else {
        AnalyticsService.logVisit({
          actionType: 'blocked_access',
          ip,
          userAgent: request.headers['user-agent'] as string | undefined,
          path: request.url,
          metadata: { context: 'login_bad_credentials', email, attempt: attempts }
        });
      }

      logger.warn(`Failed login attempt for ${email}`, { ip: request.ip });

      await redis.set(redisKey, JSON.stringify({
        attempts,
        currentPenalty: newPenalty,
        blockedUntil: newBlockedUntil
      }), 'EX', 86400 * 7);

      if (newBlockedUntil > 0) {
        const remainingMinutes = Math.ceil((newBlockedUntil - Date.now()) / 60000);
        return reply.status(429).send({ error: `Too many failed attempts. Please try again in ${remainingMinutes} minute(s).` });
      }
      return reply.status(401).send({ error: 'Invalid credentials' });
    }

    // Login successful, clear penalties
    await redis.del(redisKey);
    logger.info(`User logged in: ${user.email}`, { userId: user.id, ip: request.ip });

    // Determine folder access for non-admins
    let folders: string[] = [];
    if (user.role !== 'admin' && user.role !== 'super_admin') {
      const accessRows = await pool.query('SELECT folder_path FROM user_folder_access WHERE user_id = $1', [user.id]);
      folders = accessRows.rows.map(r => r.folder_path);
    }

    const token = jwt.sign({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      folders: user.role === 'admin' || user.role === 'super_admin' ? ['*'] : folders,
      tokenVersion: user.token_version || 1
    }, JWT_SECRET, { expiresIn: '7d' });

    // Set cookie
    reply.setCookie('token', token, {
      path: '/',
      domain: effectiveCookieDomain(request),
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 // 7 days
    });

      return { 
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          folders: user.role === 'admin' || user.role === 'super_admin' ? ['*'] : folders,
          mustChangeCredentials: user.email === 'admin@example.com' || user.password_hash === '$2b$10$6RA2zF7AVoZaXO/Wj126ROvtJnVNecG4dvJRW9Sinw1HHUV1SlWYa'
        }
      };
  });

  fastify.post('/logout', async (request: FastifyRequest, reply: FastifyReply) => {
    reply.setCookie('token', '', {
      path: '/',
      domain: effectiveCookieDomain(request),
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 0 // Expire immediately
    });
    return { success: true };
  });

  fastify.get('/me', async (request: FastifyRequest, reply: FastifyReply) => {
    const token = request.cookies.token;
    if (!token) {
      return reply.status(401).send({ error: 'No token found' });
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      
      const { rows } = await pool.query('SELECT role, email, name, preferences, password_hash FROM users WHERE id = $1', [decoded.id]);
      if (rows.length === 0) {
        return reply.status(401).send({ error: 'User not found' });
      }
      
      const role = rows[0].role;
      let folders: string[] = [];
      
      if (role === 'admin' || role === 'super_admin') {
        folders = ['*'];
      } else {
        const accessRows = await pool.query('SELECT folder_path FROM user_folder_access WHERE user_id = $1', [decoded.id]);
        folders = accessRows.rows.map(r => r.folder_path);
      }
      
      const latestUser = {
        ...decoded,
        name: rows[0].name,
        email: rows[0].email,
        role,
        folders,
        preferences: rows[0].preferences || {},
        mustChangeCredentials: rows[0].email === 'admin@example.com' || rows[0].password_hash === '$2b$10$6RA2zF7AVoZaXO/Wj126ROvtJnVNecG4dvJRW9Sinw1HHUV1SlWYa'
      };
      
      return { user: latestUser };
    } catch (error) {
      return reply.status(401).send({ error: 'Invalid token' });
    }
  });

  fastify.post('/preferences', { preHandler: [requireAuth] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = (request as any).user;
    if (!user) return reply.status(401).send({ error: 'Unauthorized' });

    const preferences = request.body;
    if (typeof preferences !== 'object' || preferences === null) {
      return reply.status(400).send({ error: 'Preferences must be an object' });
    }

    // Merge existing preferences
    const { rows } = await pool.query('SELECT preferences FROM users WHERE id = $1', [user.id]);
    let currentPrefs = {};
    if (rows.length > 0 && rows[0].preferences) {
      currentPrefs = rows[0].preferences;
    }

    const mergedPrefs = { ...currentPrefs, ...preferences };
    await pool.query('UPDATE users SET preferences = $1 WHERE id = $2', [JSON.stringify(mergedPrefs), user.id]);
    return { success: true, preferences: mergedPrefs };
  });

  fastify.put('/profile', { preHandler: requireAuth }, async (request, reply) => {
    const { name, email, currentPassword } = request.body as any;
    if (!name || !email || !currentPassword) {
      return reply.status(400).send({ error: 'Name, email, and current password are required' });
    }

    const { rows: userRows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [request.user!.id]);
    if (userRows.length === 0) return reply.status(404).send({ error: 'User not found' });

    const isValid = await bcrypt.compare(currentPassword, userRows[0].password_hash);
    if (!isValid) {
      return reply.status(400).send({ error: 'Incorrect current password' });
    }
    
    // Check email uniqueness
    const { rows } = await pool.query('SELECT id FROM users WHERE email = $1 AND id != $2', [email, request.user!.id]);
    if (rows.length > 0) {
      return reply.status(400).send({ error: 'Email already exists' });
    }

    await pool.query('UPDATE users SET name = $1, email = $2 WHERE id = $3', [name, email, request.user!.id]);
    
    logger.info(`User ${request.user!.id} updated their profile`);
    return { success: true };
  });

  fastify.put('/password', { preHandler: requireAuth }, async (request, reply) => {
    const { currentPassword, newPassword } = request.body as any;
    if (!currentPassword || !newPassword) {
      return reply.status(400).send({ error: 'Current and new password are required' });
    }

    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [request.user!.id]);
    if (rows.length === 0) return reply.status(404).send({ error: 'User not found' });

    const isValid = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!isValid) {
      return reply.status(400).send({ error: 'Incorrect current password' });
    }

    const hash = await bcrypt.hash(newPassword, 10);
    const updateRes = await pool.query(
      'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 1) + 1 WHERE id = $2 RETURNING token_version',
      [hash, request.user!.id]
    );

    const newTokenVersion = updateRes.rows[0]?.token_version || 1;

    // Re-issue cookie for the active session with updated tokenVersion
    const newToken = jwt.sign({
      id: request.user!.id,
      email: request.user!.email,
      name: request.user!.name,
      role: request.user!.role,
      folders: request.user!.folders,
      tokenVersion: newTokenVersion
    }, JWT_SECRET, { expiresIn: '7d' });

    reply.setCookie('token', newToken, {
      path: '/',
      domain: effectiveCookieDomain(request),
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60
    });

    logger.info(`User ${request.user!.id} changed their password`);
    return { success: true };
  });
}
