import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import sharp from 'sharp';
import resvg from '@resvg/resvg-js';
import { WatermarkService, type WatermarkTemplate } from '../src/modules/media/watermark.service';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';

const { Resvg } = resvg;

after(async () => {
  await pool.end().catch(() => {});
  redis.disconnect();
});

test('text watermark SVG leaves room for wide leading and trailing glyphs', async () => {
  const text = '@kahmeng@gmail.com';
  const template: WatermarkTemplate = {
    id: 'test',
    name: 'Test',
    is_default: false,
    type: 'text',
    text_content: text,
    font_family: 'Instrument Sans',
    font_weight: 'bold',
    font_style: 'normal',
    font_color: '#ffffff',
    text_align: 'center',
    letter_spacing: 0,
    line_spacing: 1.2,
    shadow_enabled: false,
    shadow_color: '#000000',
    shadow_opacity: 0,
    shadow_radius: 0,
    shadow_offset_x: 0,
    shadow_offset_y: 0,
    bg_box_enabled: false,
    bg_box_color: '#000000',
    bg_box_opacity: 0,
    bg_box_padding_x: 0,
    bg_box_padding_y: 0,
    bg_box_border_radius: 0,
    anchor: 'bottom-center',
    inset_x: 3,
    inset_y: 3,
    scale_mode: 'exact_px',
    scale_value: 160,
    rotation: 0,
    opacity: 1,
    is_tiled: false,
    allow_hd_download: false,
    restricted_tier: '1080p',
    apply_to_previews: true,
    apply_to_downloads: true
  };
  const fontDir = path.resolve(process.cwd(), 'src/assets/fonts');
  const { svg } = await WatermarkService.buildMeasuredTextSvg(template, 2000, 1000);
  const render = (source: string) => new Resvg(source, {
    font: { fontDirs: [fontDir], defaultFontFamily: 'Instrument Sans' }
  }).render().asPng();
  const { info: renderedInfo } = await sharp(render(svg)).trim().toBuffer({ resolveWithObject: true });
  const referenceSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="6000" height="300">
      <text x="3000" y="0" text-anchor="middle" dominant-baseline="hanging"
        font-family="Instrument Sans" font-weight="bold" font-size="160" fill="#ffffff">${text}</text>
    </svg>
  `;
  const { info: referenceInfo } = await sharp(render(referenceSvg)).trim().toBuffer({ resolveWithObject: true });

  assert.ok(renderedInfo.width);
  assert.ok(referenceInfo.width);
  assert.ok(referenceInfo.width > Math.round(text.length * (160 * 0.52)));
  assert.ok(
    renderedInfo.width >= referenceInfo.width,
    `Rendered width ${renderedInfo.width} clipped reference width ${referenceInfo.width}`
  );
});
