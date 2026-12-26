import { Queue, Worker } from 'bullmq';
import { redis } from '../config/redis';
import { query } from '../config/db';
import { ClusterService, RECLUSTER_BATCH_SIZE } from '../modules/ml/cluster.service';
import { faceThumbnailQueue } from './faceThumbnailQueue';
import { getExecutionMode } from './mode';

export const facialRecognitionQueue = new Queue('facial-recognition', { connection: redis });

// C-4 Fix: Debounce recluster using a Redis key + delayed job so we avoid loading all jobs into memory.
// Uses a Redis lock so only one debounce job is ever scheduled at a time.
async function scheduleRecluster(): Promise<void> {
  const LOCK_KEY = 'queue:facial-recognition:recluster-pending';
  // If a recluster is already scheduled, just extend the TTL to reset the debounce window
  const already = await redis.set(LOCK_KEY, '1', 'EX', 35, 'NX');
  if (!already) {
    // Already pending — refresh TTL to extend debounce window
    await redis.expire(LOCK_KEY, 35);
    return;
  }
  // Arm the debounce timer for 30 seconds (lock TTL of 35s gives a 5s buffer)
  await facialRecognitionQueue.add('recluster-all', {}, {
    jobId: 'debounce-recluster',
    delay: 30000,
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000
    },
    removeOnComplete: true,
    removeOnFail: { age: 3600 }
  });
}

export let facialRecognitionWorker: Worker | undefined;
if (process.env.IS_WORKER === 'true') {
  facialRecognitionWorker = new Worker('facial-recognition', async (job) => {
    if (job.name === 'recluster-all') {
      console.log('[Facial Recognition Worker] Debounce settled — starting batched recluster run.');
      // Clear the debounce lock so future triggers can schedule a new recluster
      await redis.del('queue:facial-recognition:recluster-pending');

      // Snapshot the current backlog into a checkpointed run (Redis pending set
      // + run lock). Each batch job then continues from the checkpoint, so a
      // restart resumes rather than redoing the sweep.
      const runId = await ClusterService.startReclusterRun();
      if (!runId) {
        console.log('[Facial Recognition Worker] Nothing to cluster or run already active.');
        return;
      }
      // Kick off the first batch; each batch enqueues the next one on completion.
      await facialRecognitionQueue.add('recluster-batch', { runId }, {
        jobId: `recluster-batch-${runId}`,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 86400 }
      });
      return;
    }

    if (job.name === 'recluster-batch') {
      const { runId } = job.data as { runId: string };
      const result = await ClusterService.reclusterBatch(runId, RECLUSTER_BATCH_SIZE);
      if (!result.done) {
        // Self-continuing chain: process the next chunk as its own job. This
        // keeps every job short, so the BullMQ lock never lapses (no stalls).
        await facialRecognitionQueue.add('recluster-batch', { runId }, {
          jobId: `recluster-batch-${runId}-${result.remaining}`,
          removeOnComplete: { age: 3600 },
          removeOnFail: { age: 86400 }
        });
      } else {
        await ClusterService.finishReclusterRun(runId);

        // After clustering, queue face thumbnail regeneration in bulk (not one job per person)
        const people = await query(`SELECT DISTINCT fe.media_id FROM face_embeddings fe
          JOIN people p ON p.id = fe.person_id WHERE fe.person_id IS NOT NULL LIMIT 5000`);
        if (people.rows.length > 0) {
          await faceThumbnailQueue.addBulk(people.rows.map(row => ({
            name: 'generate-face-thumbnails',
            data: { mediaId: row.media_id },
            opts: { jobId: `face-thumb-${row.media_id}`, removeOnComplete: { age: 3600 }, removeOnFail: { age: 86400 } }
          })));
        }
      }
      return;
    }

    // Otherwise, handle standard 'recognize-faces' individual job
    const { mediaId, fullPath } = job.data;
    console.log(`[Facial Recognition Worker] Scheduling recluster for: ${(fullPath || mediaId).replace(/^.*\/media_ro\//, '')}`);

    const unclustered = await query(
      'SELECT 1 FROM face_embeddings WHERE media_id = $1 AND person_id IS NULL LIMIT 1',
      [mediaId]
    );
    if (unclustered.rows.length === 0) {
      console.log(`[Facial Recognition Worker] No unclustered faces for ${mediaId}, skipping recluster.`);
    } else {
      await scheduleRecluster();
    }

    // Pipeline mode: chain to face-thumbnail per-image after recognition.
    const mode = await getExecutionMode();
    if (mode === 'pipeline') {
      await faceThumbnailQueue.add('generate-face-thumbnails', { mediaId },
        { jobId: `face-thumb-${mediaId}-${Date.now()}` });
    }
  }, {
    connection: redis,
    concurrency: parseInt(process.env.FACIAL_RECOGNITION_CONCURRENCY || '1', 10),
    // Generous lock duration: a batch is time-budgeted to ~45s of work, but the
    // lock must outlast the whole job (including retries of slow queries) or the
    // job is treated as stalled — the original failure mode.
    lockDuration: parseInt(process.env.FACIAL_RECOGNITION_LOCK_DURATION_MS || '300000', 10),
    stalledInterval: parseInt(process.env.FACIAL_RECOGNITION_STALLED_INTERVAL_MS || '60000', 10),
    maxStalledCount: 5,
    removeOnComplete: { age: 3600 },
    removeOnFail: { age: 86400 }
  });

  facialRecognitionWorker.on('failed', (job, err) => {
    const label = job?.name === 'recluster-batch' || job?.name === 'recluster-all'
      ? `recluster (${job.name}, run=${(job.data as any)?.runId ?? 'n/a'})`
      : (job?.data?.fullPath || job?.data?.mediaId || '').replace?.(/^.*\/media_ro\//, '') || 'unknown';
    console.error(`[Facial Recognition Worker] Failed for ${label}:`, err);
  });
}
