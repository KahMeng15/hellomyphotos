import { query } from '../../config/db';
import { redis, deleteKeysByPattern } from '../../config/redis';
import { v4 as uuidv4 } from 'uuid';
import { PERSON_COVER_ORDER_CLAUSE } from './personCover.utils';

const RECLUSTER_LOCK_KEY = 'recluster:running';
const RECLUSTER_LOCK_TTL_SECONDS = 6 * 60 * 60; // 6h safety TTL so a crashed run can't block forever

const pendingKey = (runId: string) => `recluster:pending:${runId}`;
const statusKey = 'clustering:status';

export const RECLUSTER_BATCH_SIZE = 1000;
// Time budget per job — well under the worker's lockDuration so lock renewal
// never lapses mid-job (the old monolithic job stalled for exactly this reason).
export const RECLUSTER_JOB_TIME_BUDGET_MS = 45_000;

export interface ReclusterBatchResult {
  runId: string;
  processed: number;
  matched: number;
  unmatched: number;
  remaining: number;
  done: boolean;
}

export class ClusterService {
  static async resolveEps(overrideEps?: number): Promise<number> {
    if (overrideEps !== undefined) return overrideEps;
    const settingRes = await query(`SELECT value FROM admin_settings WHERE key = 'ml_cluster_strictness'`);
    if (settingRes.rows.length > 0) {
      return parseFloat(settingRes.rows[0].value) || 0.35;
    }
    return 0.35;
  }

  /**
   * Start a resumable recluster run: snapshot the current set of unassigned face
   * ids into a Redis set (the checkpoint), guarded by a run lock so only one
   * run is active at a time. Returns the runId, or null if a run is active.
   */
  static async startReclusterRun(): Promise<string | null> {
    const acquired = await redis.set(RECLUSTER_LOCK_KEY, '1', 'EX', RECLUSTER_LOCK_TTL_SECONDS, 'NX');
    if (!acquired) {
      console.log('[Clustering] A recluster run is already active — skipping.');
      return null;
    }
    const runId = uuidv4();
    const idsRes = await query(`SELECT id FROM face_embeddings WHERE person_id IS NULL`);
    if (idsRes.rows.length === 0) {
      await redis.del(RECLUSTER_LOCK_KEY);
      return null;
    }
    // Chunked SADD to keep pipeline size sane on very large backlogs
    const CHUNK = 5000;
    for (let i = 0; i < idsRes.rows.length; i += CHUNK) {
      const chunk = idsRes.rows.slice(i, i + CHUNK).map(r => String(r.id));
      await redis.sadd(pendingKey(runId), ...chunk);
    }
    await redis.expire(pendingKey(runId), RECLUSTER_LOCK_TTL_SECONDS);
    console.log(`[Clustering] Run ${runId} started with ${idsRes.rows.length} unassigned faces.`);
    return runId;
  }

  /**
   * Process one bounded batch of the run. Faces with no assigned neighbour within
   * eps are left unassigned (NOT minted as singleton people) so a later pass can
   * match them once more faces are assigned; they simply drop out of this run's
   * pending set. The pending set in Redis is the checkpoint — a resumed run
   * continues exactly where this batch stopped.
   */
  static async reclusterBatch(runId: string, batchSize: number = RECLUSTER_BATCH_SIZE): Promise<ReclusterBatchResult> {
    const eps = await ClusterService.resolveEps();
    const key = pendingKey(runId);

    const totalRes = await query(`SELECT COUNT(*)::int as total FROM face_embeddings`);
    const total = parseInt(totalRes.rows[0].total, 10);

    const ids = await redis.spop(key, batchSize);
    const faceIds: string[] = Array.isArray(ids) ? ids : (ids ? [ids] : []);

    const start = Date.now();
    let processed = 0;
    let matched = 0;
    let unmatched = 0;

    for (const faceId of faceIds) {
      // Time-budget guard: stop mid-batch and let the continuation job resume.
      // SPOP removed only the ids we hold locally, so any popped-but-unprocessed
      // ids are pushed back into the pending set below before breaking.
      if (Date.now() - start > RECLUSTER_JOB_TIME_BUDGET_MS) {
        if (faceIds.length - processed > 0) {
          const notProcessed = faceIds.slice(processed);
          await redis.sadd(key, ...notProcessed);
        }
        break;
      }

      const vecRes = await query(
        `SELECT embedding::text as vector FROM face_embeddings WHERE id = $1`,
        [faceId]
      );
      if (vecRes.rows.length === 0) { processed++; continue; } // face deleted mid-run
      const raw = vecRes.rows[0].vector;
      const embeddingString = typeof raw === 'string'
        ? (raw.startsWith('[') ? raw : `[${raw}]`)
        : `[${raw.join(',')}]`;

      // Nearest-neighbour search restricted to already-assigned faces. The
      // HNSW index (idx_face_embeddings_embedding) serves the ordering; the
      // filter keeps the ever-growing unassigned pool out of the scan.
      const nnRes = await query(`
        SELECT person_id, (embedding <=> $1::vector) as distance
        FROM face_embeddings
        WHERE person_id IS NOT NULL
        ORDER BY embedding <=> $1::vector
        LIMIT 50
      `, [embeddingString]);

      let personId: string | null = null;
      for (const nn of nnRes.rows) {
        if (nn.person_id !== null && parseFloat(nn.distance) < eps) {
          personId = nn.person_id;
          break;
        }
      }

      if (personId) {
        await query(`UPDATE face_embeddings SET person_id = $1 WHERE id = $2`, [personId, faceId]);
        matched++;
      } else {
        // No assigned neighbour within eps — try to seed a NEW cluster with the
        // nearest still-unassigned face (DBSCAN core-point semantics, minPts=1):
        // two unassigned faces within eps of each other form a new person. This
        // is what lets fresh photo batches cluster at all instead of every face
        // staying unassigned forever.
        const seedRes = await query(`
          SELECT id, (embedding <=> $1::vector) as distance
          FROM face_embeddings
          WHERE person_id IS NULL AND id <> $2
          ORDER BY embedding <=> $1::vector
          LIMIT 1
        `, [embeddingString, faceId]);

        if (seedRes.rows.length > 0 && parseFloat(seedRes.rows[0].distance) < eps) {
          const newPersonId = uuidv4();
          await query(`INSERT INTO people (id, name) VALUES ($1, '')`, [newPersonId]);
          await query(
            `UPDATE face_embeddings SET person_id = $1 WHERE id = ANY($2::uuid[])`,
            [newPersonId, [faceId, seedRes.rows[0].id]]
          );
          matched += 2;
        } else {
          // Deliberately leave unassigned for a future incremental pass rather
          // than minting a one-face person (prevents singleton proliferation).
          unmatched++;
        }
      }
      processed++;
    }

    const remaining = await redis.scard(key);
    const elapsed = (Date.now() - start) / 1000;
    const rate = processed / Math.max(elapsed, 0.001);
    const etaSeconds = rate > 0 ? Math.round(remaining / rate) : 0;

    await redis.set(statusKey, JSON.stringify({
      active: true,
      runId,
      processed,
      total,
      remaining,
      matched,
      unmatched,
      etaSeconds,
      rate
    }), 'EX', 300);

    console.log(`[Clustering] Run ${runId}: batch processed=${processed} matched=${matched} unmatched=${unmatched} remaining=${remaining} (${rate.toFixed(1)} faces/s, eta ${etaSeconds}s)`);

    return { runId, processed, matched, unmatched, remaining, done: remaining === 0 };
  }

  /**
   * Finish a run: rebuild the people table from assignments, invalidate caches
   * and release the run lock + checkpoint.
   */
  static async finishReclusterRun(runId: string): Promise<void> {
    await query(`
      INSERT INTO people (id, name, face_count, cover_face_id, cover_media_id, updated_at)
      SELECT
        agg.person_id,
        '',
        agg.cnt,
        rep.id,
        rep.media_id,
        agg.latest
      FROM (
        SELECT person_id, COUNT(*)::int as cnt, MAX(created_at) as latest
        FROM face_embeddings
        WHERE person_id IS NOT NULL
        GROUP BY person_id
      ) agg
      CROSS JOIN LATERAL (
        SELECT fe.id, fe.media_id
        FROM face_embeddings fe
        JOIN media_files m ON m.id = fe.media_id
        WHERE fe.person_id = agg.person_id
          AND m.mime_type LIKE 'image/%'
        ORDER BY ${PERSON_COVER_ORDER_CLAUSE}
        LIMIT 1
      ) rep
      ON CONFLICT (id) DO UPDATE SET
        face_count = EXCLUDED.face_count,
        cover_face_id = COALESCE(people.cover_face_id, EXCLUDED.cover_face_id),
        cover_media_id = COALESCE(people.cover_media_id, EXCLUDED.cover_media_id),
        updated_at = EXCLUDED.updated_at
    `);

    // Invalidate face cache in Redis
    try {
      await deleteKeysByPattern('faces:list:*');
    } catch {}

    await redis.del(pendingKey(runId));
    await redis.del(RECLUSTER_LOCK_KEY);
    await redis.set(statusKey, JSON.stringify({ active: false, runId }), 'EX', 300);

    console.log(`[Clustering] Run ${runId} complete.`);
  }

  /**
   * Compatibility wrapper for admin routes: run a full recluster to completion
   * (used by the synchronous /api/admin/recluster-faces endpoint).
   */
  static async reclusterFaces(overrideEps?: number, _minSamples: number = 1): Promise<void> {
    const runId = await ClusterService.startReclusterRun();
    if (!runId) {
      // Nothing unassigned, or another run is active — still refresh the table.
      await ClusterService.finishReclusterRun('orphan-refresh');
      return;
    }
    try {
      let result = await ClusterService.reclusterBatch(runId);
      while (!result.done) {
        result = await ClusterService.reclusterBatch(runId);
      }
      await ClusterService.finishReclusterRun(runId);
    } catch (err) {
      // Release the lock so future runs aren't blocked; pending set expires via TTL.
      await redis.del(RECLUSTER_LOCK_KEY).catch(() => {});
      throw err;
    }
  }
}
