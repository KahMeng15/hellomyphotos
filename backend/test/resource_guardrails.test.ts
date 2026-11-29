import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pool, query } from '../src/config/db';
import { redis } from '../src/config/redis';

const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hellomyphotos-cache-'));
process.env.CACHE_ROOT = cacheRoot;
redis.on('error', () => {});
const { StagingService } = await import('../src/modules/staging/staging.service');

after(async () => {
  await pool.end().catch(() => {});
  redis.disconnect();
  await fs.rm(cacheRoot, { recursive: true, force: true });
});

test('database retries stay pre-execution and burst evaluations run serially', async () => {
  const connectDescriptor = Object.getOwnPropertyDescriptor(pool, 'connect');
  let failFirstConnect = true;
  let retryProbeExecutions = 0;
  let queryFailureExecutions = 0;
  let burstQueries = 0;
  let activeBurstQueries = 0;
  let maxActiveBurstQueries = 0;

  Object.defineProperty(pool, 'connect', {
    configurable: true,
    value: async () => {
      if (failFirstConnect) {
        failFirstConnect = false;
        throw Object.assign(new Error('socket reset before query'), { code: 'ECONNRESET' });
      }

      return {
        query: async (text: string) => {
          if (text === 'SELECT retry_probe') retryProbeExecutions += 1;
          if (text === 'SELECT fail_during_execution') {
            queryFailureExecutions += 1;
            throw Object.assign(new Error('socket reset during query'), { code: 'ECONNRESET' });
          }
          if (text.includes('FROM media_files m')) {
            burstQueries += 1;
            activeBurstQueries += 1;
            maxActiveBurstQueries = Math.max(maxActiveBurstQueries, activeBurstQueries);
            await new Promise(resolve => setTimeout(resolve, 20));
            activeBurstQueries -= 1;
          }
          return { rows: [] };
        },
        release: () => {}
      };
    }
  });

  try {
    await query('SELECT retry_probe');
    assert.equal(retryProbeExecutions, 1);

    await assert.rejects(query('SELECT fail_during_execution'), /socket reset during query/);
    assert.equal(queryFailureExecutions, 1);

    await Promise.all([
      StagingService.evaluateBurstsForFolder('mutex-test-a'),
      StagingService.evaluateBurstsForFolder('mutex-test-a'),
      StagingService.evaluateBurstsForFolder('mutex-test-b')
    ]);
    assert.equal(burstQueries, 2);
    assert.equal(maxActiveBurstQueries, 1);
  } finally {
    if (connectDescriptor) {
      Object.defineProperty(pool, 'connect', connectDescriptor);
    } else {
      Reflect.deleteProperty(pool, 'connect');
    }
  }
});
