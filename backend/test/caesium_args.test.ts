import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/config/db';
import { buildCaesiumArgs } from '../src/modules/gdrive/caesium.service';

after(async () => {
  await pool.end().catch(() => {});
});

test('Caesium adds no-upscale only once when both dimensions are configured', () => {
  const args = buildCaesiumArgs(
    { width: 1920, height: 1920 },
    '/tmp/caesium-output',
    '/tmp/photo.jpg'
  );

  assert.equal(args.filter(arg => arg === '--no-upscale').length, 1);
  const widthIndex = args.indexOf('--width');
  assert.deepEqual(args.slice(widthIndex, widthIndex + 4), ['--width', '1920', '--height', '1920']);
});

test('Caesium omits no-upscale when no dimensions are configured', () => {
  const args = buildCaesiumArgs(
    { quality: 80 },
    '/tmp/caesium-output',
    '/tmp/photo.jpg'
  );

  assert.equal(args.includes('--no-upscale'), false);
});
