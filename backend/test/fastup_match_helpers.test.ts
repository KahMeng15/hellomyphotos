import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { FastUpService } from '../src/modules/staging/fastup.service';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';

after(async () => {
  await pool.end().catch(() => {});
  redis.disconnect();
});

// Access private static helpers for unit testing.
const svc = FastUpService as unknown as {
  extractNormalizedBase(fileName: string): string;
  extractCameraToken(base: string): string | null;
  extractEmbeddedCaptureTime(fileName: string): string | null;
};

test('extractCameraToken reads trailing token from KM- watermarked media names', () => {
  assert.equal(svc.extractCameraToken(svc.extractNormalizedBase('KM-20261210-114412-00114-DSC04595.jpg')), 'dsc04595');
  assert.equal(svc.extractCameraToken(svc.extractNormalizedBase('km-20261210-114412-00114-dsc04402.jpg')), 'dsc04402');
});

test('extractCameraToken reads leading token from raw camera filenames', () => {
  assert.equal(svc.extractCameraToken(svc.extractNormalizedBase('DSC04416_20261210_092858_e363.JPG')), 'dsc04416');
  assert.equal(svc.extractCameraToken('dsc04137_20261210_083711_ab12'), 'dsc04137');
  assert.equal(svc.extractCameraToken('dsc04595'), 'dsc04595');
});

test('extractCameraToken returns null for non-camera names', () => {
  assert.equal(svc.extractCameraToken('img_1234'), null);
  assert.equal(svc.extractCameraToken('pxl-20261210-a1'), null);
  assert.equal(svc.extractCameraToken('photo'), null);
});

test('extractEmbeddedCaptureTime parses timestamp embedded in camera filenames', () => {
  assert.equal(svc.extractEmbeddedCaptureTime('DSC04416_20261210_092858_e363.JPG'), '2026-12-10T09:28:58');
  assert.equal(svc.extractEmbeddedCaptureTime('DSC04416-20261210-092858.JPG'), '2026-12-10T09:28:58');
  // KM- watermarked names also embed a date/time; that is expected, the
  // FILENAME_TIME fallback only runs against staging filenames.
  assert.equal(svc.extractEmbeddedCaptureTime('KM-20261210-114412.jpg'), '2026-12-10T11:44:12');
  assert.equal(svc.extractEmbeddedCaptureTime('holiday_photo.jpg'), null);
});
