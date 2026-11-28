import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/config/db';
import { buildCaesiumArgs } from '../src/modules/gdrive/caesium.service';

after(async () => {
  await pool.end().catch(() => {});
});

test('Caesium uses the longest edge for equal width and height limits', () => {
  const args = buildCaesiumArgs(
    { width: 1920, height: 1920 },
    '/tmp/caesium-output',
    '/tmp/photo.jpg'
  );

  assert.equal(args.filter(arg => arg === '--no-upscale').length, 1);
  assert.deepEqual(args.slice(args.indexOf('--long-edge'), args.indexOf('--long-edge') + 2), ['--long-edge', '1920']);
  assert.equal(args.includes('--width'), false);
  assert.equal(args.includes('--height'), false);
});

test('Caesium selects one limiting dimension while preserving the source aspect ratio', () => {
  const cases = [
    {
      label: 'landscape',
      dimensions: { width: 3000, height: 1000 },
      expected: ['--width', '1920']
    },
    {
      label: 'portrait',
      dimensions: { width: 1000, height: 3000 },
      expected: ['--height', '1080']
    },
    {
      label: 'landscape with rotated EXIF orientation',
      dimensions: { width: 1000, height: 3000, orientation: 6 },
      expected: ['--width', '1920']
    }
  ];

  for (const testCase of cases) {
    const args = buildCaesiumArgs(
      { width: 1920, height: 1080 },
      '/tmp/caesium-output',
      '/tmp/photo.jpg',
      testCase.dimensions
    );

    const dimensionIndex = args.indexOf(testCase.expected[0]);
    assert.deepEqual(args.slice(dimensionIndex, dimensionIndex + 2), testCase.expected, testCase.label);
    assert.equal(args.filter(arg => arg === '--width' || arg === '--height').length, 1);
  }
});

test('Caesium omits no-upscale when no dimensions are configured', () => {
  const args = buildCaesiumArgs(
    { quality: 80 },
    '/tmp/caesium-output',
    '/tmp/photo.jpg'
  );

  assert.equal(args.includes('--no-upscale'), false);
});
