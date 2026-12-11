import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FastUpService, ScopeSecurity } from '../src/modules/staging/fastup.service';
import { StagingService, sanitizeSessionId } from '../src/modules/staging/staging.service';
import { STAGING_ROOT } from '../src/utils/mediaPath';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';

after(async () => {
  await pool.end().catch(() => {});
  redis.disconnect();
});

test('ScopeSecurity normalizes paths and prevents traversal', () => {
  assert.equal(ScopeSecurity.normalizePath('/Wedding_2026\\Day1/../Day2/'), 'Wedding_2026/Day1/Day2');
  assert.equal(ScopeSecurity.normalizePath('../../../etc/passwd'), 'etc/passwd');
  assert.equal(ScopeSecurity.normalizePath('  /  '), '');
});

test('ScopeSecurity enforces folder scopes and ancestor visibility', () => {
  const scopes = ['Events/Wedding_2026/Ceremony'];
  assert.equal(ScopeSecurity.isPathAllowed('Events/Wedding_2026/Ceremony', scopes), true);
  assert.equal(ScopeSecurity.isPathAllowed('Events/Wedding_2026/Ceremony/VIP', scopes), true);
  assert.equal(ScopeSecurity.isPathAllowed('Events/Wedding_2026', scopes), false);
  assert.equal(ScopeSecurity.isPathAllowed('Events/Other', scopes), false);

  assert.equal(ScopeSecurity.isPathAncestor('', scopes), true);
  assert.equal(ScopeSecurity.isPathAncestor('Events', scopes), true);
  assert.equal(ScopeSecurity.isPathAncestor('Events/Wedding_2026', scopes), true);
  assert.equal(ScopeSecurity.isPathAncestor('Events/Other', scopes), false);

  const visible = ScopeSecurity.filterAccessibleFolders(
    ['Events', 'Events/Wedding_2026', 'Events/Wedding_2026/Ceremony', 'Events/Wedding_2026/Reception', 'Private/Admin'],
    scopes
  );
  assert.deepEqual(visible, ['Events', 'Events/Wedding_2026', 'Events/Wedding_2026/Ceremony']);
});

test('ScopeSecurity.escapeLikePattern escapes SQL LIKE wildcards', () => {
  assert.equal(ScopeSecurity.escapeLikePattern('Event_2026%Test\\1'), 'Event\\_2026\\%Test\\\\1');
});

test('FastUpService counts nested cache files and ignores hidden entries', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fastup-cache-size-'));
  await fs.promises.mkdir(path.join(root, 'nested'));
  await fs.promises.mkdir(path.join(root, '.hidden'));
  await fs.promises.writeFile(path.join(root, 'visible.bin'), Buffer.alloc(7));
  await fs.promises.writeFile(path.join(root, 'nested', 'photo.jpg'), Buffer.alloc(5));
  await fs.promises.writeFile(path.join(root, '.hidden', 'ignored.bin'), Buffer.alloc(100));

  try {
    assert.equal(await FastUpService.getDirectorySizeBytes(root), 12);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('sanitizeSessionId strips dangerous characters and traversal segments', () => {
  assert.equal(sanitizeSessionId('../Events/Wedding_2026'), 'Events/Wedding_2026');
  assert.equal(sanitizeSessionId('..hidden/sub..dir'), 'hidden/sub_dir');
});

test('sanitizeSessionId preserves spaces so session and media folder names match', () => {
  assert.equal(sanitizeSessionId('UPM/2026/Evergreen 1.0'), 'UPM/2026/Evergreen 1.0');
  assert.equal(sanitizeSessionId('Event 2026 / Wedding'), 'Event 2026/Wedding');
});

test('StagingService chunked upload init, chunk save, status, and scope enforcement', async () => {
  const sessionId = 'test_fastup_session_unit';
  const fileName = 'DSC0001.JPG';
  const chunk0 = Buffer.from('hello-');
  const chunk1 = Buffer.from('world!');
  const totalSize = chunk0.length + chunk1.length;

  const initRes = await StagingService.initChunkedUpload({
    sessionId,
    fileName,
    totalSize,
    chunkSize: 256 * 1024
  });

  const chunkDir = path.join(STAGING_ROOT, '.chunks', initRes.uploadId);
  try {
    assert.equal(initRes.sessionId, sessionId);
    assert.equal(initRes.fileName, fileName);
    assert.equal(initRes.uploadedBytes, 0);
    assert.deepEqual(initRes.receivedChunks, []);

    const allowedPhotog = { scopes: [sessionId] };
    const forbiddenPhotog = { scopes: ['other_session'] };

    // Out-of-scope photographer must be rejected on chunk & status
    await assert.rejects(
      () => StagingService.saveUploadChunk(initRes.uploadId, 0, chunk0, forbiddenPhotog),
      /Forbidden:/
    );
    await assert.rejects(
      () => StagingService.getChunkedUploadStatus(initRes.uploadId, forbiddenPhotog),
      /Forbidden:/
    );

    // In-scope photographer succeeds
    const c0 = await StagingService.saveUploadChunk(initRes.uploadId, 0, chunk0, allowedPhotog);
    assert.equal(c0.bytesWritten, chunk0.length);

    const statusMid = await StagingService.getChunkedUploadStatus(initRes.uploadId, allowedPhotog);
    assert.equal(statusMid.uploadedBytes, chunk0.length);
    assert.deepEqual(statusMid.receivedChunks, [0]);

    // Re-init after simulated disconnect resumes from existing chunk 0
    const resumed = await StagingService.initChunkedUpload({ sessionId, fileName, totalSize });
    assert.equal(resumed.uploadId, initRes.uploadId);
    assert.deepEqual(resumed.receivedChunks, [0]);

    // Upload chunk 1
    await StagingService.saveUploadChunk(initRes.uploadId, 1, chunk1, allowedPhotog);
    const statusFull = await StagingService.getChunkedUploadStatus(initRes.uploadId, allowedPhotog);
    assert.equal(statusFull.uploadedBytes, totalSize);
    assert.deepEqual(statusFull.receivedChunks, [0, 1]);
  } finally {
    await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('StagingService.cleanupStaleTempUploads removes expired chunks/tmp and keeps fresh ones', async () => {
  const chunksRoot = path.join(STAGING_ROOT, '.chunks');
  const tmpRoot = path.join(STAGING_ROOT, '.tmp');
  const staleChunkDir = path.join(chunksRoot, '0000000000000000000000000000dead');
  const freshChunkDir = path.join(chunksRoot, '0000000000000000000000000000beef');
  const staleTmpFile = path.join(tmpRoot, 'stale_test_upload.tmp');

  await fs.promises.mkdir(staleChunkDir, { recursive: true });
  await fs.promises.mkdir(freshChunkDir, { recursive: true });
  await fs.promises.mkdir(tmpRoot, { recursive: true });
  await fs.promises.writeFile(staleTmpFile, 'stale');

  const oldTime = new Date(Date.now() - 72 * 60 * 60 * 1000);
  await fs.promises.utimes(staleChunkDir, oldTime, oldTime);
  await fs.promises.utimes(staleTmpFile, oldTime, oldTime);

  try {
    const res = await StagingService.cleanupStaleTempUploads(48 * 60 * 60 * 1000);
    assert.ok(res.removedChunks >= 1);
    assert.ok(res.removedTmp >= 1);
    assert.equal(fs.existsSync(staleChunkDir), false);
    assert.equal(fs.existsSync(staleTmpFile), false);
    assert.equal(fs.existsSync(freshChunkDir), true);
  } finally {
    await fs.promises.rm(staleChunkDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(freshChunkDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(staleTmpFile, { force: true }).catch(() => {});
  }
});
