import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { CacheTrackerService } from './cacheTracker.service';
import { ArchiveCacheService } from './archiveCache.service';
import ffmpeg from 'fluent-ffmpeg';
import { encode } from 'blurhash';
import { query } from '../../config/db';

const defaultCacheDir = fs.existsSync('/app/cache') ? '/app/cache' : path.resolve(process.cwd(), '../volumes/cache_rw');
const CACHE_ROOT = path.resolve(process.env.CACHE_ROOT || defaultCacheDir);

// Limit sharp memory usage in the video worker too
sharp.cache({ memory: 64, files: 0, items: 20 });
sharp.concurrency(1);

// Cache VAAPI availability so we don't probe /dev/dri on every video
let vaapiAvailable: boolean | null = null;
async function isVaapiAvailable(): Promise<boolean> {
  if (vaapiAvailable !== null) return vaapiAvailable;
  try {
    await fs.promises.access('/dev/dri/renderD128', fs.constants.R_OK);
    vaapiAvailable = true;
  } catch {
    vaapiAvailable = false;
  }
  console.log(`[VideoService] VAAPI hardware acceleration: ${vaapiAvailable ? 'ENABLED' : 'disabled (falling back to software)'}`);
  return vaapiAvailable;
}

// Transcode a single file to MP4 using VAAPI (h264_vaapi) if available, else libx264
function transcodeToMp4(inputPath: string, outputPath: string, useVaapi: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const cmd = ffmpeg(inputPath).save(outputPath);

    if (useVaapi) {
      cmd
        .inputOptions(['-hwaccel vaapi', '-hwaccel_device /dev/dri/renderD128'])
        .videoCodec('h264_vaapi')
        .audioCodec('aac')
        .outputOptions([
          "-vf scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,format=nv12,hwupload",
          "-b:v 2M",
          "-maxrate 2.5M",
          "-bufsize 5M",
          "-profile:v high",
          "-c:a aac",
          "-b:a 128k",
          "-movflags +faststart"
        ])
        .on('end', () => resolve())
        .on('error', (err) => {
          console.warn(`[VideoService] VAAPI MP4 encode failed (${err.message}), retrying with libx264`);
          try { fs.unlinkSync(outputPath); } catch (e) {}
          transcodeToMp4Software(inputPath, outputPath).then(resolve).catch(reject);
        });
    } else {
      cmd
        .videoCodec('libx264')
        .audioCodec('aac')
        .outputOptions([
          "-preset veryfast",
          "-pix_fmt yuv420p",
          "-vf scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale='trunc(iw/2)*2':'trunc(ih/2)*2'",
          "-crf 28",
          "-maxrate 2.5M",
          "-bufsize 5M",
          "-c:a aac", 
          "-b:a 128k",
          "-movflags +faststart"
        ])
        .on('end', () => resolve())
        .on('error', (err) => {
          console.warn(`[VideoService] MP4 transcode failed for ${inputPath}:`, err.message);
          try { fs.unlinkSync(outputPath); } catch (e) {}
          reject(err);
        });
    }
  });
}

function transcodeToMp4Software(inputPath: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .save(outputPath)
      .videoCodec('libx264')
      .audioCodec('aac')
      .outputOptions([
          "-preset veryfast",
          "-pix_fmt yuv420p",
          "-vf scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale='trunc(iw/2)*2':'trunc(ih/2)*2'",
          "-crf 28",
          "-maxrate 2.5M",
          "-bufsize 5M",
          "-c:a aac", 
          "-b:a 128k",
          "-movflags +faststart"
      ])
      .on('end', () => resolve())
      .on('error', (err) => {
        console.warn(`[VideoService] Software MP4 transcode failed for ${inputPath}:`, err.message);
        try { fs.unlinkSync(outputPath); } catch (e) {}
        reject(err);
      });
  });
}

// WebM transcoding is always software — VP9 VAAPI is unreliable.
// Run sequentially AFTER MP4 to avoid CPU contention with VAAPI.
function transcodeToWebm(inputPath: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .save(outputPath)
      .videoCodec('libvpx')
      .audioCodec('libvorbis')
      .outputOptions(['-b:v 1M', '-deadline realtime', '-cpu-used 5'])
      .on('end', () => resolve())
      .on('error', (err) => {
        console.warn(`[VideoService] WebM transcode failed for ${inputPath}:`, err.message);
        try { fs.unlinkSync(outputPath); } catch (e) {}
        reject(err);
      });
  });
}

export class VideoService {
  /**
   * Extracts a 480p frame thumbnail from a video and saves blurhash and has_thumbnail to DB.
   */
  static async extractThumbnail(mediaId: string, fullPath: string): Promise<{ hasThumbnail: boolean; blurhash: string | null }> {
    const dir480 = path.join(CACHE_ROOT, '480p');
    await fs.promises.mkdir(dir480, { recursive: true });

    const thumb480Out = path.join(dir480, `${mediaId}.webp`);
    const tempFrameFile = `temp_frame_${mediaId}.png`;
    const tempFramePath = path.join(dir480, tempFrameFile);

    let hasThumbnail = false;
    let bHash: string | null = null;

    // Extract a frame thumbnail using ffmpeg
    await new Promise<void>((resolve) => {
      ffmpeg(fullPath)
        .screenshots({ timestamps: ['10%'], filename: tempFrameFile, folder: dir480, size: '?x480' })
        .on('end', () => resolve())
        .on('error', (err) => {
          console.warn(`[VideoService] Screenshot extraction warning for ${fullPath}:`, err.message);
          resolve();
        });
    });

    if (fs.existsSync(tempFramePath)) {
      try {
        const buffer480 = await sharp(tempFramePath)
          .resize({ width: 854, height: 480, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 65 })
          .toBuffer();

        await fs.promises.writeFile(thumb480Out, buffer480);
        CacheTrackerService.recordWrite('480p', buffer480.length).catch(() => {});
        hasThumbnail = true;

        const rawImage = await sharp(buffer480)
          .raw()
          .ensureAlpha()
          .resize(32, 32, { fit: 'inside' })
          .toBuffer({ resolveWithObject: true });

        bHash = encode(
          new Uint8ClampedArray(rawImage.data),
          rawImage.info.width,
          rawImage.info.height,
          4, 3
        );
      } catch (err: any) {
        console.warn(`[VideoService] Frame processing warning for ${fullPath}:`, err.message);
      } finally {
        try { await fs.promises.unlink(tempFramePath); } catch (e) {}
      }
    }

    await query(
      `UPDATE media_files SET has_thumbnail = $1, blurhash = COALESCE(blurhash, $2), updated_at = NOW() WHERE id = $3`,
      [hasThumbnail, bHash, mediaId]
    );

    return { hasThumbnail, blurhash: bHash };
  }

  static async processVideo(mediaId: string, fullPath: string) {
    try {
      if (!fs.existsSync(fullPath)) {
        console.warn(`[VideoService] File does not exist on disk: ${fullPath}`);
        await query(
          `UPDATE media_files SET processing_error = 'FILE_NOT_FOUND', failed_attempts = COALESCE(failed_attempts, 0) + 1, updated_at = NOW() WHERE id = $1`,
          [mediaId]
        ).catch(() => {});
        return { hasThumbnail: false, blurhash: null, isTranscoded: false };
      }

      const dirMp4 = path.join(CACHE_ROOT, 'transcoded', 'mp4');
      const dirWebm = path.join(CACHE_ROOT, 'transcoded', 'webm');
      await fs.promises.mkdir(dirMp4, { recursive: true });
      await fs.promises.mkdir(dirWebm, { recursive: true });

      // 1. Extract a frame thumbnail using ffmpeg
      const { hasThumbnail, blurhash: bHash } = await this.extractThumbnail(mediaId, fullPath);

      // 2. Transcode: MP4 first (VAAPI if available), then WebM (always software, sequential)
      const mp4Out = path.join(dirMp4, `${mediaId}.mp4`);
      const webmOut = path.join(dirWebm, `${mediaId}.webm`);
      let isTranscoded = false;

      try {
        const useVaapi = await isVaapiAvailable();
        // Sequential — avoids two CPU-heavy ffmpeg processes competing simultaneously
        await transcodeToMp4(fullPath, mp4Out, useVaapi);
        await transcodeToWebm(fullPath, webmOut);

        isTranscoded = fs.existsSync(mp4Out) && fs.existsSync(webmOut);
        if (fs.existsSync(mp4Out)) {
          const s = await fs.promises.stat(mp4Out).catch(() => null);
          if (s) CacheTrackerService.recordWrite('transcoded', s.size).catch(() => {});
        }
        if (fs.existsSync(webmOut)) {
          const s = await fs.promises.stat(webmOut).catch(() => null);
          if (s) CacheTrackerService.recordWrite('transcoded', s.size).catch(() => {});
        }
        await query(
          `UPDATE media_files SET is_transcoded = $1, transcoded_mp4_path = $2, transcoded_webm_path = $3, updated_at = NOW() WHERE id = $4`,
          [isTranscoded, isTranscoded ? mp4Out : null, isTranscoded ? webmOut : null, mediaId]
        );
        // Write-through to the archive tier (NAS). Fire-and-forget: failures
        // are logged inside and left for the host-side reconciler to retry.
        if (isTranscoded) {
          ArchiveCacheService.copyToArchive('mp4', mediaId).catch(() => {});
          ArchiveCacheService.copyToArchive('webm', mediaId).catch(() => {});
        }
      } catch (err: any) {
        console.warn(`[VideoService] Transcoding failed for ${fullPath}:`, err.message);
        // Record the failure in the DB so it's operator-visible and the row
        // doesn't look silently healthy (failed_attempts = 0, error = NULL).
        await query(
          `UPDATE media_files SET processing_error = $1, failed_attempts = COALESCE(failed_attempts, 0) + 1, updated_at = NOW() WHERE id = $2`,
          [err.message.slice(0, 200), mediaId]
        ).catch(() => {});
      }

      return { hasThumbnail, blurhash: bHash, isTranscoded };

    } catch (err: any) {
      console.error(`[VideoService] Failed to process video ${fullPath}:`, err.message);
      throw err;
    }
  }
}
