import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';
import { JWT_SECRET, requireAuth } from '../src/utils/auth';

redis.on('error', () => {});

after(async () => {
  await pool.end().catch(() => {});
  redis.disconnect();
});

test('requireAuth does not report database failures as invalid credentials', async () => {
  const server = Fastify();
  server.get('/protected', { preHandler: requireAuth }, async () => ({ success: true }));

  const queryDescriptor = Object.getOwnPropertyDescriptor(pool, 'query');
  let queryCount = 0;
  let failOnQuery = 1;
  Object.defineProperty(pool, 'query', {
    configurable: true,
    value: async () => {
      queryCount += 1;
      if (queryCount === failOnQuery) {
        throw new Error('simulated database outage');
      }
      return {
        rows: [{ role: 'user', email: 'user@example.com', password_hash: 'not-default', token_version: 1 }]
      };
    }
  });

  try {
    const invalidJwtResponse = await server.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: 'Bearer invalid' }
    });
    assert.equal(invalidJwtResponse.statusCode, 401);
    assert.equal(queryCount, 0);

    const token = jwt.sign({ id: '00000000-0000-0000-0000-000000000001' }, JWT_SECRET);
    const userLookupResponse = await server.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(userLookupResponse.statusCode, 503);
    assert.deepEqual(userLookupResponse.json(), {
      error: 'Authentication service temporarily unavailable'
    });

    queryCount = 0;
    failOnQuery = 2;
    const folderLookupResponse = await server.inject({
      method: 'GET',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(folderLookupResponse.statusCode, 503);
    assert.deepEqual(folderLookupResponse.json(), {
      error: 'Authentication service temporarily unavailable'
    });
  } finally {
    if (queryDescriptor) {
      Object.defineProperty(pool, 'query', queryDescriptor);
    } else {
      Reflect.deleteProperty(pool, 'query');
    }
    await server.close();
  }
});
