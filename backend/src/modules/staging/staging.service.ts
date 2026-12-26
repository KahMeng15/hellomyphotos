import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getAppUrl } from '../../utils/appUrl';
import { pipeline } from 'stream/promises';
import { query } from '../../config/db';
import { redis, deleteKeysByPattern } from '../../config/redis';
import { STAGING_ROOT, CACHE_ROOT, MEDIA_ROOT, resolveMediaFullPath } from '../../utils/mediaPath';
import { dispatchMediaFile } from '../../queue/dispatch';
import { thumbnailQueue } from '../../queue/thumbnailQueue';
import { invalidateShareCache } from '../../utils/auth';
import { MediaService } from '../media/media.service';
import { ScopeSecurity } from './fastup.service';

const RAW_EXTENSIONS = new Set([
  '.cr2', '.cr3', '.nef', '.nrw', '.arw', '.srf', '.sr2',
  '.dng', '.raf', '.rw2', '.orf', '.pef', '.raw'
]);

export function isRawFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return RAW_EXTENSIONS.has(ext);
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function cleanFolderPathValue(folderPath: string): string {
  const normalized = (folderPath || '').trim().replace(/\\/g, '/');
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '/') start++;
  while (end > start && normalized[end - 1] === '/') end--;
  return normalized.slice(start, end);
}

export function sanitizeSessionId(sessionId: string): string {
  if (!sessionId) return '';
  return sessionId
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map(seg => seg.trim())
    .filter(seg => seg.length > 0 && seg !== '.' && seg !== '..')
    .map(seg => {
      // Remove leading dots and replace dangerous characters without polynomial regexes.
      // Spaces are preserved (matching the filename sanitizers below) so that a session
      // path keeps the exact name typed by the photographer — otherwise the migrated
      // media folder (which keeps the natural name) can never match and the folder
      // can never publish (see Evergreen 1.0 incident, 2026-12-11).
      const noLeadingDots = seg.replace(/^\.+/, '');
      const safeChars = noLeadingDots.replace(/[^a-zA-Z0-9_\-. ]/g, '_').replace(/\.{2,}/g, '_');
      // Trim underscores/spaces safely without polynomial backtracking
      let start = 0;
      let end = safeChars.length;
      while (start < end && (safeChars[start] === '_' || safeChars[start] === ' ')) start++;
      while (end > start && (safeChars[end - 1] === '_' || safeChars[end - 1] === ' ')) end--;
      return safeChars.slice(start, end);
    })
    .filter(seg => seg.length > 0)
    .join('/');
}

export function getMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.heic':
      return 'image/heic';
    case '.heif':
      return 'image/heif';
    case '.cr2':
      return 'image/x-canon-cr2';
    case '.cr3':
      return 'image/x-canon-cr3';
    case '.nef':
    case '.nrw':
      return 'image/x-nikon-nef';
    case '.arw':
    case '.srf':
    case '.sr2':
      return 'image/x-sony-arw';
    case '.dng':
      return 'image/x-adobe-dng';
    case '.raf':
      return 'image/x-fuji-raf';
    case '.rw2':
      return 'image/x-panasonic-rw2';
    case '.orf':
      return 'image/x-olympus-orf';
    case '.pef':
      return 'image/x-pentax-pef';
    case '.mp4':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    default:
      return 'image/jpeg';
  }
}

export interface StagingUploadResult {
  id: string;
  fileName: string;
  sessionId: string;
  folderPath: string;
  sizeBytes: number;
  mimeType: string;
  width?: number | null;
  height?: number | null;
  isFavorite?: boolean;
}

export interface StagingSessionShare {
  id: string;
  shareToken: string;
  shareUrl: string;
  isActive: boolean;
  expiresAt: string | null;
  allowDownloadImages: boolean;
  allowDownloadFolder: boolean;
  watermarkEnabled: boolean;
  onlyFavorites?: boolean;
  createdAt: string;
}

export interface StagingSessionSummary {
  sessionId: string;
  folderPath: string;
  photoCount: number;
  sizeBytes: number;
  createdAt: string;
  lastModifiedAt: string;
  shares: StagingSessionShare[];
}

export class StagingService {
  /**
   * Pre-flight deduplication check for bad-network photographers.
   * Returns which files in a batch already exist in the staging session with matching size.
   */
  static async checkExistingFiles(
    sessionId: string,
    files: Array<{ fileName: string; sizeBytes?: number }>
  ): Promise<{ existing: Array<{ fileName: string; id: string; sizeBytes: number }>; missing: string[] }> {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) {
      throw new Error('Invalid or missing sessionId');
    }

    const sanitizedNames = files.map(f => ({
      rawName: f.fileName,
      safeName: path.basename(f.fileName).replace(/[^a-zA-Z0-9_\-. ]/g, '_'),
      sizeBytes: typeof f.sizeBytes === 'number' ? f.sizeBytes : undefined
    }));

    const dbRes = await query(
      `SELECT id, file_name, size_bytes FROM media_files WHERE folder_path = $1 AND file_name = ANY($2::text[])`,
      [safeSessionId, sanitizedNames.map(f => f.safeName)]
    );

    const byName = new Map<string, { id: string; sizeBytes: number }>();
    for (const row of dbRes.rows) {
      byName.set(row.file_name, { id: row.id, sizeBytes: Number(row.size_bytes) });
    }

    const existing: Array<{ fileName: string; id: string; sizeBytes: number }> = [];
    const missing: string[] = [];

    for (const item of sanitizedNames) {
      const record = byName.get(item.safeName);
      if (record && (item.sizeBytes === undefined || record.sizeBytes === item.sizeBytes)) {
        const diskPath = path.join(STAGING_ROOT, safeSessionId, item.safeName);
        try {
          const st = await fs.promises.stat(diskPath);
          if (st.size > 0 && (item.sizeBytes === undefined || st.size === item.sizeBytes)) {
            existing.push({ fileName: item.rawName, id: record.id, sizeBytes: record.sizeBytes });
            continue;
          }
        } catch {}
      }
      missing.push(item.rawName);
    }

    return { existing, missing };
  }

  /**
   * Initializes or resumes a chunked upload session for bad-network resilience.
   */
  static async initChunkedUpload(params: {
    sessionId: string;
    fileName: string;
    totalSize: number;
    mimeType?: string;
    isFavorite?: boolean;
    chunkSize?: number;
  }) {
    const safeSessionId = sanitizeSessionId(params.sessionId);
    if (!safeSessionId) throw new Error('Invalid or missing sessionId');

    const safeFileName = path.basename(params.fileName).replace(/[^a-zA-Z0-9_\-. ]/g, '_');
    if (!safeFileName) throw new Error('Invalid filename');

    if (!Number.isFinite(params.totalSize) || params.totalSize <= 0) {
      throw new Error('totalSize must be a positive number');
    }

    const chunkSize = Math.max(256 * 1024, Math.min(params.chunkSize || 2 * 1024 * 1024, 16 * 1024 * 1024));
    // Deterministic uploadId per (session, filename, totalSize) so disconnected clients auto-resume the same upload
    const uploadId = crypto
      .createHash('sha256')
      .update(`${safeSessionId}:${safeFileName}:${params.totalSize}`)
      .digest('hex')
      .slice(0, 32);

    const chunkDir = path.join(STAGING_ROOT, '.chunks', uploadId);
    await fs.promises.mkdir(chunkDir, { recursive: true });

    const metaPath = path.join(chunkDir, 'meta.json');
    const meta = {
      uploadId,
      sessionId: safeSessionId,
      fileName: safeFileName,
      totalSize: params.totalSize,
      chunkSize,
      mimeType: params.mimeType || getMimeType(safeFileName),
      isFavorite: params.isFavorite,
      updatedAt: new Date().toISOString()
    };
    await fs.promises.writeFile(metaPath, JSON.stringify(meta));

    const status = await this.getChunkedUploadStatus(uploadId);
    return {
      ...status,
      chunkSize,
      sessionId: safeSessionId,
      fileName: safeFileName
    };
  }

  /**
   * Validates uploadId, reads chunk session metadata, and enforces photographer scope.
   */
  private static async readAndAuthorizeChunkMeta(uploadId: string, photographer?: any) {
    if (!/^[a-f0-9]{32}$/.test(uploadId)) throw new Error('Invalid uploadId');
    const chunksRoot = path.resolve(STAGING_ROOT, '.chunks');
    const chunkDir = path.resolve(chunksRoot, uploadId);
    if (!chunkDir.startsWith(chunksRoot + path.sep)) {
      throw new Error('Invalid uploadId');
    }
    const metaPath = path.resolve(chunkDir, 'meta.json');
    if (!metaPath.startsWith(chunkDir + path.sep)) {
      throw new Error('Invalid meta path');
    }
    const metaRaw = await fs.promises.readFile(metaPath, 'utf8').catch(() => null);
    if (!metaRaw) throw new Error('Upload session not found or expired');
    const meta = JSON.parse(metaRaw);
    if (photographer && !ScopeSecurity.isPathAllowed(meta.sessionId, photographer.scopes)) {
      throw new Error(`Forbidden: Cannot access upload for '${meta.sessionId}'. Outside allowed scope.`);
    }
    return { chunkDir, meta };
  }

  /**
   * Saves a single chunk atomically for a resumable upload.
   */
  static async saveUploadChunk(uploadId: string, chunkIndex: number, streamOrBuffer: NodeJS.ReadableStream | Buffer, photographer?: any) {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) throw new Error('Invalid chunkIndex');
    const { chunkDir } = await this.readAndAuthorizeChunkMeta(uploadId, photographer);
    const chunksRoot = path.resolve(STAGING_ROOT, '.chunks');
    if (!chunkDir.startsWith(chunksRoot + path.sep)) {
      throw new Error('Invalid chunk directory');
    }

    const partPath = path.resolve(chunkDir, `.chunk_${chunkIndex}.part-${crypto.randomBytes(4).toString('hex')}`);
    const finalChunkPath = path.resolve(chunkDir, `chunk_${chunkIndex}`);
    if (!partPath.startsWith(chunkDir + path.sep) || !finalChunkPath.startsWith(chunkDir + path.sep)) {
      throw new Error('Invalid chunk path');
    }

    try {
      if (Buffer.isBuffer(streamOrBuffer)) {
        await fs.promises.writeFile(partPath, streamOrBuffer);
      } else {
        const ws = fs.createWriteStream(partPath);
        await pipeline(streamOrBuffer, ws);
      }
      const st = await fs.promises.stat(partPath);
      if (st.size === 0) {
        throw new Error('Empty chunk received (connection dropped)');
      }
      await fs.promises.rename(partPath, finalChunkPath);
      return { uploadId, chunkIndex, bytesWritten: st.size };
    } catch (err) {
      await fs.promises.unlink(partPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Returns which chunks and total bytes have been received for an uploadId.
   */
  static async getChunkedUploadStatus(uploadId: string, photographer?: any) {
    const { chunkDir, meta } = await this.readAndAuthorizeChunkMeta(uploadId, photographer);
    const chunksRoot = path.resolve(STAGING_ROOT, '.chunks');
    if (!chunkDir.startsWith(chunksRoot + path.sep)) {
      throw new Error('Invalid chunk directory');
    }

    const entries = await fs.promises.readdir(chunkDir, { withFileTypes: true }).catch(() => []);
    const receivedChunks: number[] = [];
    let uploadedBytes = 0;

    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith('chunk_')) {
        const idx = Number(entry.name.slice(6));
        if (Number.isInteger(idx) && idx >= 0) {
          const entryPath = path.resolve(chunkDir, path.basename(entry.name));
          if (!entryPath.startsWith(chunkDir + path.sep)) continue;
          const st = await fs.promises.stat(entryPath).catch(() => null);
          if (st && st.size > 0) {
            receivedChunks.push(idx);
            uploadedBytes += st.size;
          }
        }
      }
    }
    receivedChunks.sort((a, b) => a - b);

    return {
      uploadId,
      sessionId: meta.sessionId,
      fileName: meta.fileName,
      totalSize: meta.totalSize,
      uploadedBytes,
      receivedChunks
    };
  }

  /**
   * Assembles all chunks into the final staging file atomically and indexes it.
   */
  static async completeChunkedUpload(uploadId: string, photographer?: any): Promise<StagingUploadResult> {
    const { chunkDir, meta } = await this.readAndAuthorizeChunkMeta(uploadId, photographer);
    const chunksRoot = path.resolve(STAGING_ROOT, '.chunks');
    if (!chunkDir.startsWith(chunksRoot + path.sep)) {
      throw new Error('Invalid chunk directory');
    }

    const status = await this.getChunkedUploadStatus(uploadId, photographer);
    if (status.receivedChunks.length === 0) {
      throw new Error('No chunks uploaded yet');
    }

    // Verify contiguous chunk indices 0..N-1
    for (let i = 0; i < status.receivedChunks.length; i++) {
      if (status.receivedChunks[i] !== i) {
        throw new Error(`Missing chunk index ${i}`);
      }
    }
    if (status.uploadedBytes !== meta.totalSize) {
      throw new Error(`Incomplete upload: received ${status.uploadedBytes} of ${meta.totalSize} bytes`);
    }

    const sessionDir = path.join(STAGING_ROOT, meta.sessionId);
    await fs.promises.mkdir(sessionDir, { recursive: true });
    const targetFilePath = path.join(sessionDir, meta.fileName);
    const tempPartPath = path.join(sessionDir, `.${meta.fileName}.part-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);

    try {
      const ws = fs.createWriteStream(tempPartPath);
      try {
        for (const idx of status.receivedChunks) {
          const chunkPath = path.resolve(chunkDir, `chunk_${idx}`);
          if (!chunkPath.startsWith(chunkDir + path.sep)) {
            throw new Error('Invalid chunk path');
          }
          await new Promise<void>((resolve, reject) => {
            const rs = fs.createReadStream(chunkPath);
            rs.on('error', reject);
            ws.on('error', reject);
            rs.on('end', resolve);
            rs.pipe(ws, { end: false });
          });
        }
        await new Promise<void>((resolve, reject) => {
          ws.on('error', reject);
          ws.end(() => resolve());
        });
      } catch (err) {
        ws.destroy();
        throw err;
      }

      await fs.promises.rename(tempPartPath, targetFilePath);
    } catch (err) {
      await fs.promises.unlink(tempPartPath).catch(() => {});
      throw err;
    }

    // Clean up chunk directory in background
    fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});

    return this.finalizeUploadedFile(
      meta.sessionId,
      meta.fileName,
      targetFilePath,
      meta.mimeType,
      meta.isFavorite
    );
  }

  /**
   * Save an uploaded file to /app/staging/<sessionId>/<filename>
   * and index it in media_files.
   */
  static async saveUploadedFile(
    sessionId: string,
    rawFileName: string,
    fileStreamOrBuffer: NodeJS.ReadableStream | Buffer,
    detectedMimeType?: string,
    isFavorite?: boolean
  ): Promise<StagingUploadResult> {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) {
      throw new Error('Invalid or missing sessionId');
    }

    const safeFileName = path.basename(rawFileName).replace(/[^a-zA-Z0-9_\-. ]/g, '_');
    if (!safeFileName) {
      throw new Error('Invalid filename');
    }

    const sessionDir = path.join(STAGING_ROOT, safeSessionId);
    await fs.promises.mkdir(sessionDir, { recursive: true });

    const targetFilePath = path.join(sessionDir, safeFileName);
    const tempPartPath = path.join(sessionDir, `.${safeFileName}.part-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);

    // Save to disk using atomic temp part file to avoid corrupted files on dropped networks
    try {
      if (Buffer.isBuffer(fileStreamOrBuffer)) {
        await fs.promises.writeFile(tempPartPath, fileStreamOrBuffer);
      } else {
        const writeStream = fs.createWriteStream(tempPartPath);
        await pipeline(fileStreamOrBuffer, writeStream);
      }

      const tempStat = await fs.promises.stat(tempPartPath);
      if (tempStat.size === 0) {
        throw new Error('Upload aborted: received 0 bytes (connection dropped)');
      }

      // Deduplicate identical uploads within the same session (same size + SHA-256)
      try {
        const existingStat = await fs.promises.stat(targetFilePath);
        if (existingStat.size === tempStat.size) {
          const [incomingHash, existingHash] = await Promise.all([
            computeFileSha256(tempPartPath),
            computeFileSha256(targetFilePath)
          ]);
          if (incomingHash === existingHash) {
            const existingRow = await query(
              `SELECT id, mime_type, size_bytes, img_width, img_height FROM media_files WHERE folder_path = $1 AND file_name = $2`,
              [safeSessionId, safeFileName]
            );
            if (existingRow.rows.length > 0) {
              await fs.promises.unlink(tempPartPath).catch(() => {});
              const row = existingRow.rows[0];
              return {
                id: row.id,
                fileName: safeFileName,
                sessionId: safeSessionId,
                folderPath: safeSessionId,
                sizeBytes: Number(row.size_bytes),
                mimeType: row.mime_type || getMimeType(safeFileName),
                width: row.img_width ?? null,
                height: row.img_height ?? null,
              } as StagingUploadResult;
            }
          }
        }
      } catch {
        // targetFilePath does not exist yet; proceed with normal save
      }

      // Atomically move complete file into destination
      await fs.promises.rename(tempPartPath, targetFilePath);
    } catch (streamErr: any) {
      try {
        await fs.promises.unlink(tempPartPath);
      } catch {}
      throw streamErr;
    }

    return this.finalizeUploadedFile(safeSessionId, safeFileName, targetFilePath, detectedMimeType, isFavorite);
  }

  /**
   * Shared post-write finalization: EXIF extraction, DB upsert, cache invalidation, and background queue dispatch.
   */
  private static async finalizeUploadedFile(
    safeSessionId: string,
    safeFileName: string,
    targetFilePath: string,
    detectedMimeType?: string,
    isFavorite?: boolean
  ): Promise<StagingUploadResult> {
    const stat = await fs.promises.stat(targetFilePath);
    const mimeType = detectedMimeType && detectedMimeType !== 'application/octet-stream'
      ? detectedMimeType
      : getMimeType(safeFileName);

    const inoPart = stat.ino ? `ino-${stat.ino}-` : '';
    const fileIdentifier = `${inoPart}sz-${stat.size}-mt-${Math.floor(stat.mtimeMs)}`;
    const folderPath = safeSessionId;

    let exifJson: any = null;
    let width: number | null = null;
    let height: number | null = null;

    let fileHandle: fs.promises.FileHandle | null = null;
    try {
      // Read the whole file (capped) rather than only the first 128 KB: many
      // cameras place EXIF after large preview/maker-note blocks, so a truncated
      // buffer yields no dateTimeOriginal/model and breaks FastUp matching.
      const statFull = await fs.promises.stat(targetFilePath);
      const EXIF_READ_CAP = 64 * 1024 * 1024;
      const readLen = Math.min(statFull.size, EXIF_READ_CAP);
      const exifBuffer = Buffer.alloc(readLen);
      fileHandle = await fs.promises.open(targetFilePath, 'r');
      const { bytesRead } = await fileHandle.read(exifBuffer, 0, readLen, 0);
      await fileHandle.close();
      fileHandle = null;

      const exifrModule = await import('exifr');
      const exifr = exifrModule.default || exifrModule;
      const rawData = await exifr.parse(exifBuffer.subarray(0, bytesRead), {
        tiff: true,
        exif: true,
        gps: true,
        translateKeys: true,
        translateValues: true,
        reviveValues: false
      }).catch(() => null);

      if (rawData) {
        // Normalize into the same shape MediaMetadataService produces, so
        // EXACT_EXIF matching (dateTimeOriginal/model) works for staging rows.
        const make = rawData.Make || rawData.make || null;
        const model = rawData.Model || rawData.model || null;
        const offset = rawData.OffsetTimeOriginal || rawData.OffsetTime || rawData.OffsetTimeDigitized || null;
        const { parseExifDateTime } = await import('../media/metadata.service');
        const dtOriginal = parseExifDateTime(rawData.DateTimeOriginal || rawData.dateTimeOriginal, offset);
        const createDate = parseExifDateTime(rawData.CreateDate || rawData.createDate, offset);
        const modifyDate = parseExifDateTime(rawData.ModifyDate || rawData.modifyDate, offset);

        exifJson = {
          ...rawData,
          model,
          make,
          timestamp: dtOriginal || createDate || modifyDate || null,
          dateTimeOriginal: dtOriginal,
          DateTimeOriginal: dtOriginal,
          createDate: createDate || dtOriginal,
          CreateDate: createDate || dtOriginal,
          modifyDate,
          ModifyDate: modifyDate
        };

        width = rawData.ImageWidth || rawData.ExifImageWidth || rawData.width || null;
        height = rawData.ImageHeight || rawData.ExifImageHeight || rawData.height || null;

        const orient = rawData.Orientation;
        const isRotated90 = (typeof orient === 'number' && [5, 6, 7, 8].includes(orient)) ||
          (typeof orient === 'string' && (orient.includes('90') || orient.includes('270') || orient.includes('Rotate 90') || orient.includes('Rotate 270')));
        if (isRotated90 && width && height) {
          const temp = width;
          width = height;
          height = temp;
        }
      }
    } catch {
      // Non-critical EXIF extraction failure
    } finally {
      if (fileHandle) {
        try { await fileHandle.close(); } catch {}
      }
    }

    if (!width || !height) {
      try {
        const sharpModule = await import('sharp');
        const sharp = sharpModule.default || sharpModule;
        const meta = await sharp(targetFilePath).metadata();
        width = meta.width || null;
        height = meta.height || null;
      } catch {}
    }

    // Upsert into media_files
    let mediaId: string;
    const existingRow = await query(
      `SELECT id, size_bytes, has_1080p, has_thumbnail FROM media_files WHERE folder_path = $1 AND file_name = $2`,
      [folderPath, safeFileName]
    );

    const sameSizeRetry = existingRow.rows.length > 0 && Number(existingRow.rows[0].size_bytes) === stat.size;

    if (existingRow.rows.length > 0) {
      mediaId = existingRow.rows[0].id;
      const resetThumbs = !sameSizeRetry;
      if (typeof isFavorite === 'boolean') {
        await query(
          `UPDATE media_files 
           SET size_bytes = $1, mime_type = $2, file_identifier = $3, exif_json = COALESCE($4, exif_json),
               img_width = COALESCE($5, img_width), img_height = COALESCE($6, img_height),
               has_1080p = CASE WHEN $9 THEN false ELSE has_1080p END,
               has_thumbnail = CASE WHEN $9 THEN false ELSE has_thumbnail END,
               is_staged = true, is_favorite = $8, updated_at = NOW() 
           WHERE id = $7`,
          [stat.size, mimeType, fileIdentifier, exifJson ? JSON.stringify(exifJson) : null, width, height, mediaId, isFavorite, resetThumbs]
        );
      } else {
        await query(
          `UPDATE media_files 
           SET size_bytes = $1, mime_type = $2, file_identifier = $3, exif_json = COALESCE($4, exif_json),
               img_width = COALESCE($5, img_width), img_height = COALESCE($6, img_height),
               has_1080p = CASE WHEN $8 THEN false ELSE has_1080p END,
               has_thumbnail = CASE WHEN $8 THEN false ELSE has_thumbnail END,
               is_staged = true, updated_at = NOW() 
           WHERE id = $7`,
          [stat.size, mimeType, fileIdentifier, exifJson ? JSON.stringify(exifJson) : null, width, height, mediaId, resetThumbs]
        );
      }
    } else {
      const insertRes = await query(
        `INSERT INTO media_files 
         (folder_path, file_name, mime_type, size_bytes, file_identifier, exif_json, img_width, img_height, is_staged, is_favorite) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9) 
         RETURNING id`,
        [folderPath, safeFileName, mimeType, stat.size, fileIdentifier, exifJson ? JSON.stringify(exifJson) : null, width, height, isFavorite ?? false]
      );
      mediaId = insertRes.rows[0].id;
    }

    // Ensure folder_settings entry exists for this folder so it appears in web gallery immediately
    await query(`
      INSERT INTO folder_settings (folder_path)
      VALUES ($1)
      ON CONFLICT (folder_path) DO NOTHING
    `, [folderPath]).catch(() => {});

    // Non-blocking directory cache invalidation so slow-network clients get immediate 200 OK
    deleteKeysByPattern('folder_dirs_v2:*').catch(() => {});

    // Dispatch background processing to BullMQ workers (skip redundant re-processing on identical retry)
    if (!sameSizeRetry || !existingRow.rows[0].has_1080p || !existingRow.rows[0].has_thumbnail) {
      const jobData = {
        mediaId,
        fullPath: targetFilePath,
        mimeType
      };

      dispatchMediaFile(jobData).catch(err => {
        console.warn(`[Staging] BullMQ dispatch warning for ${safeFileName}:`, err.message);
      });

      if (process.env.INLINE_MEDIA_PROCESSING === 'true' && process.env.IS_WORKER !== 'true') {
        MediaService.processImage(mediaId, targetFilePath).catch(() => {});
      }
    }

    // Also trigger Google Drive upload if an active sync exists for this staging session (or parent staging session)
    if (safeFileName.toLowerCase().endsWith('.jpg') || safeFileName.toLowerCase().endsWith('.jpeg')) {
      query(
        `SELECT id, account_id, gdrive_folder_id, folder_path FROM folder_gdrive_syncs 
         WHERE source_type = 'FASTUP' AND is_active = true
           AND ($1 = folder_path OR $1 LIKE folder_path || '/%')
         ORDER BY LENGTH(folder_path) DESC LIMIT 1`,
        [folderPath]
      ).then(res => {
        if (res.rows.length > 0) {
          const sync = res.rows[0];
          let relativePath = '';
          if (folderPath.length > sync.folder_path.length) {
            relativePath = folderPath.slice(sync.folder_path.length).replace(/^\/+|\/+$/g, '');
          }
          import('../../queue/gdriveSyncQueue').then(({ gdriveSyncQueue }) => {
            gdriveSyncQueue.add('upload-file', {
              type: 'upload-file',
              syncId: sync.id,
              accountId: sync.account_id,
              gdriveFolderId: sync.gdrive_folder_id,
              localFilePath: targetFilePath,
              fileName: safeFileName,
              relativePath
            }).catch(e => console.warn(`[Staging GDrive] Failed to queue upload for ${safeFileName}:`, e.message));
          });
        }
      }).catch(() => {});
    }

    // Schedule server-side burst evaluation and curation
    this.scheduleBurstClustering(folderPath);

    return {
      id: mediaId,
      fileName: safeFileName,
      sessionId: safeSessionId,
      folderPath,
      sizeBytes: stat.size,
      mimeType,
      width,
      height,
      isFavorite: isFavorite ?? false
    };
  }

  /**
   * Generate an on-demand public share link for a staging session.
   */
  static async createShare(
    sessionId: string,
    options: {
      mediaId?: string | null;
      allowDownloadImages?: boolean;
      allowDownloadFolder?: boolean;
      watermarkEnabled?: boolean;
      watermarkTemplateId?: string | null;
      expiresAt?: string | null;
      createdBy?: string;
      allowViewModeToggle?: boolean;
      showHiddenAlternates?: boolean;
      allowHeroSelection?: boolean;
      defaultStagingView?: string;
      allowFavorites?: boolean;
      onlyFavorites?: boolean;
      forceNew?: boolean;
      label?: string | null;
    } = {}
  ): Promise<{ shareToken: string; shareUrl: string; folderPath: string; sessionId: string; mediaId?: string | null; expiresAt: string | null }> {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) {
      throw new Error('Invalid or missing sessionId');
    }

    const folderPath = safeSessionId;
    const sessionDir = path.join(STAGING_ROOT, safeSessionId);

    // Verify session folder or media exists (check both unified path and legacy staging/ prefix)
    const countRes = await query(
      `SELECT COUNT(*)::int as count FROM media_files WHERE folder_path = $1 OR folder_path = $2`,
      [folderPath, `staging/${safeSessionId}`]
    );
    const photoCount = countRes.rows[0]?.count || 0;

    if (photoCount === 0 && !fs.existsSync(sessionDir)) {
      throw new Error(`Staging session '${safeSessionId}' not found or has no photos`);
    }

    const targetOnlyFavorites = Boolean(options.onlyFavorites);

    // Check if an active share link already exists (matching folder/mediaId AND only_favorites mode)
    const existingShare = options.mediaId
      ? await query(
          `SELECT id, share_token, expires_at 
           FROM shared_folders 
           WHERE media_id = $1 AND is_active = true AND only_favorites = $2 AND (expires_at IS NULL OR expires_at > NOW())
           ORDER BY created_at DESC LIMIT 1`,
          [options.mediaId, targetOnlyFavorites]
        )
      : await query(
          `SELECT id, share_token, expires_at 
           FROM shared_folders 
           WHERE (folder_path = $1 OR folder_path = $2) AND media_id IS NULL AND is_active = true AND only_favorites = $3 AND (expires_at IS NULL OR expires_at > NOW())
           ORDER BY created_at DESC LIMIT 1`,
          [folderPath, `staging/${safeSessionId}`, targetOnlyFavorites]
        );

    let shareToken: string;
    let finalExpiresAt: string | null = options.expiresAt || null;

    const allowViewModeToggle = options.allowViewModeToggle ?? true;
    const showHiddenAlternates = options.showHiddenAlternates ?? true;
    const allowHeroSelection = options.allowHeroSelection ?? false;
    const defaultStagingView = options.defaultStagingView || 'all';

    if (!options.forceNew && existingShare.rows.length > 0 && !options.expiresAt && !options.watermarkTemplateId) {
      shareToken = existingShare.rows[0].share_token;
      finalExpiresAt = existingShare.rows[0].expires_at;

      await query(
        `UPDATE shared_folders 
         SET allow_view_mode_toggle = COALESCE($1, allow_view_mode_toggle),
             show_hidden_alternates = COALESCE($2, show_hidden_alternates),
             allow_hero_selection = COALESCE($3, allow_hero_selection),
             default_staging_view = COALESCE($4, default_staging_view),
             allow_favorites = COALESCE($5, allow_favorites)
         WHERE id = $6`,
        [options.allowViewModeToggle, options.showHiddenAlternates, options.allowHeroSelection, options.defaultStagingView, options.allowFavorites, existingShare.rows[0].id]
      );
    } else {
      shareToken = crypto.randomBytes(16).toString('base64url');
      const allowImages = options.allowDownloadImages ?? true;
      const allowFolder = options.allowDownloadFolder ?? true;
      const watermark = options.watermarkEnabled ?? Boolean(options.watermarkTemplateId);
      const allowFavorites = options.allowFavorites ?? true;

      // Resolve user id if not provided
      let createdBy = options.createdBy || null;
      if (!createdBy) {
        const adminRes = await query(`SELECT id FROM users WHERE role IN ('admin', 'super_admin') LIMIT 1`);
        if (adminRes.rows.length > 0) createdBy = adminRes.rows[0].id;
      }

      await query(
        `INSERT INTO shared_folders 
         (folder_path, media_id, share_token, allow_download_images, allow_download_folder, watermark_enabled, watermark_template_id, expires_at, created_by, is_active, allow_view_mode_toggle, show_hidden_alternates, allow_hero_selection, default_staging_view, allow_favorites, only_favorites, label)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10, $11, $12, $13, $14, $15, $16)`,
        [folderPath, options.mediaId || null, shareToken, allowImages, allowFolder, watermark, options.watermarkTemplateId || null, finalExpiresAt, createdBy, allowViewModeToggle, showHiddenAlternates, allowHeroSelection, defaultStagingView, allowFavorites, targetOnlyFavorites, options.label || null]
      );

      invalidateShareCache(shareToken);
    }

    // Prioritize high-priority thumbnail generation for any pending photos in this session
    setImmediate(async () => {
      try {
        const pendingFiles = await query(
          `SELECT id, file_name, mime_type, folder_path 
           FROM media_files 
           WHERE folder_path = $1 AND (has_thumbnail = false OR has_1080p = false)`,
          [folderPath]
        );
        const bulkJobs = pendingFiles.rows
          .filter(f => f.mime_type.startsWith('image/'))
          .map(f => ({
            name: 'generate-thumbnail',
            data: { mediaId: f.id, fullPath: resolveMediaFullPath(f.folder_path, f.file_name), mimeType: f.mime_type, skipCascade: true },
            opts: { priority: 1 }
          }));
        if (bulkJobs.length > 0) {
          await thumbnailQueue.addBulk(bulkJobs).catch(() => {});
        }
      } catch (err: any) {
        console.warn('[Staging] Failed to prioritize session thumbnails:', err.message);
      }
    });

    const appDomain = getAppUrl().url;
    const shareUrl = appDomain ? `${appDomain}/share/${shareToken}` : `/share/${shareToken}`;

    return {
      shareToken,
      shareUrl,
      folderPath,
      sessionId: safeSessionId,
      mediaId: options.mediaId || null,
      expiresAt: finalExpiresAt
    };
  }

  /**
   * Returns all directory paths across media_files, MEDIA_ROOT (indexed in DB), and STAGING_ROOT.
   */
  static async listFolders(): Promise<string[]> {
    const cacheKey = 'cache:staging:folders';
    try {
      const cached = await redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {}

    const foldersSet = new Set<string>();

    // 1. Fetch real existing folders from media_files, folder_settings, and photographer_tokens
    // Uses indexed DB query (<90ms) instead of synchronous unbounded recursive readdir over CIFS network mount (71s)
    try {
      const dbFolders = await query(`
        SELECT DISTINCT folder_path FROM (
          SELECT folder_path FROM media_files WHERE folder_path != '' AND folder_path IS NOT NULL
          UNION
          SELECT folder_path FROM folder_settings WHERE folder_path != '' AND folder_path IS NOT NULL
          UNION
          SELECT folder_path FROM photographer_tokens WHERE folder_path != '' AND folder_path IS NOT NULL
        ) sub
      `);
      for (const row of dbFolders.rows) {
        if (row.folder_path) {
          const raw = String(row.folder_path).trim();
          const clean = raw.replace(/^staging\//, '').trim();
          if (clean) foldersSet.add(clean);
          if (raw) foldersSet.add(raw);

          // Add intermediate ancestor directories (e.g. "Comcil 26-27/All/Sub" -> "Comcil 26-27", "Comcil 26-27/All")
          const parts = clean.split('/').filter(Boolean);
          let acc = '';
          for (let i = 0; i < parts.length - 1; i++) {
            acc = acc ? `${acc}/${parts[i]}` : parts[i];
            if (acc) foldersSet.add(acc);
          }
        }
      }
    } catch (e: any) {
      console.warn('[Staging] Failed querying DB folders:', e.message);
    }

    // 2. Scan staging filesystem (STAGING_ROOT) - lightweight local directories only
    if (fs.existsSync(STAGING_ROOT)) {
      async function walkStaging(currentDir: string, relPath: string) {
        try {
          const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory() && !entry.name.startsWith('.')) {
              const nextRel = relPath ? `${relPath}/${entry.name}` : entry.name;
              foldersSet.add(nextRel);
              await walkStaging(path.join(currentDir, entry.name), nextRel);
            }
          }
        } catch {}
      }
      await walkStaging(STAGING_ROOT, '');
    }

    const folders = Array.from(foldersSet);
    folders.sort();

    try {
      await redis.set(cacheKey, JSON.stringify(folders), 'EX', 3600);
    } catch {}

    return folders;
  }

  /**
   * Creates a directory within STAGING_ROOT with recursive support.
   */
  static async createFolder(folderPath: string): Promise<string> {
    const cleanPath = sanitizeSessionId(folderPath);
    if (!cleanPath) {
      throw new Error('Invalid folder path');
    }

    const targetDir = path.join(STAGING_ROOT, cleanPath);
    const resolvedTarget = path.resolve(targetDir);
    const resolvedRoot = path.resolve(STAGING_ROOT);

    if (!resolvedTarget.startsWith(resolvedRoot)) {
      throw new Error('Access denied: folder path outside staging root');
    }

    await fs.promises.mkdir(resolvedTarget, { recursive: true });

    // Register folder in folder_settings so web gallery sees it immediately
    await query(`
      INSERT INTO folder_settings (folder_path)
      VALUES ($1)
      ON CONFLICT (folder_path) DO NOTHING
    `, [cleanPath]).catch(() => {});

    // Invalidate Redis directory caches
    await deleteKeysByPattern('folder_dirs_v2:*').catch(() => {});
    await redis.del('cache:staging:folders').catch(() => {});

    return cleanPath;
  }

  /**
   * Returns list of staging sessions, photo count, and active share URLs.
   */
  static async listSessions(): Promise<StagingSessionSummary[]> {
    const sessionMap = new Map<string, {
      sessionId: string;
      folderPath: string;
      photoCount: number;
      sizeBytes: number;
      createdAt: string;
      lastModifiedAt: string;
      shares: StagingSessionShare[];
    }>();

    // 1. Scan filesystem for session directories in STAGING_ROOT
    if (fs.existsSync(STAGING_ROOT)) {
      try {
        const folders = await this.listFolders();
        const statsResults = await Promise.all(
          folders.map(async (rel) => {
            const fullDir = path.join(STAGING_ROOT, rel);
            try {
              const stat = await fs.promises.stat(fullDir);
              return stat.isDirectory() ? { rel, stat } : null;
            } catch {
              return null;
            }
          })
        );
        for (const item of statsResults) {
          if (!item) continue;
          sessionMap.set(item.rel, {
            sessionId: item.rel,
            folderPath: `staging/${item.rel}`,
            photoCount: 0,
            sizeBytes: 0,
            createdAt: item.stat.birthtime.toISOString(),
            lastModifiedAt: item.stat.mtime.toISOString(),
            shares: []
          });
        }
      } catch (err: any) {
        console.error('[Staging] Failed to scan STAGING_ROOT folders:', err.message);
      }
    }

    // 2. Query media_files in DB for all staging sessions
    const dbMediaRes = await query(`
      SELECT folder_path, COUNT(*)::int as photo_count, COALESCE(SUM(size_bytes), 0)::bigint as total_bytes,
             MIN(created_at) as first_created, MAX(created_at) as last_created
      FROM media_files
      WHERE is_staged = true OR folder_path LIKE 'staging/%'
      GROUP BY folder_path
    `);

    for (const row of dbMediaRes.rows) {
      const sessionId = row.folder_path.replace(/^staging\/?/, '');
      const safeId = sanitizeSessionId(sessionId);
      const existing = sessionMap.get(safeId);
      if (existing) {
        existing.photoCount = row.photo_count;
        existing.sizeBytes = Number(row.total_bytes);
        if (row.first_created) existing.createdAt = new Date(row.first_created).toISOString();
        if (row.last_created) existing.lastModifiedAt = new Date(row.last_created).toISOString();
      } else {
        sessionMap.set(safeId, {
          sessionId: safeId,
          folderPath: safeId,
          photoCount: row.photo_count,
          sizeBytes: Number(row.total_bytes),
          createdAt: row.first_created ? new Date(row.first_created).toISOString() : new Date().toISOString(),
          lastModifiedAt: row.last_created ? new Date(row.last_created).toISOString() : new Date().toISOString(),
          shares: []
        });
      }
    }

    // 3. Query shared_folders in DB for active share tokens
    const appDomain = getAppUrl().url;
    const sharesRes = await query(`
      SELECT id, folder_path, share_token, is_active, expires_at, allow_download_images, allow_download_folder, watermark_enabled, only_favorites, created_at
      FROM shared_folders
      WHERE (folder_path LIKE 'staging/%' OR folder_path = ANY($1::text[]))
        AND media_id IS NULL
        AND person_id IS NULL
        AND is_active = true
        AND (expires_at IS NULL OR expires_at > NOW())
      ORDER BY created_at DESC
    `, [Array.from(sessionMap.keys())]);

    for (const s of sharesRes.rows) {
      const sessionId = s.folder_path.replace(/^staging\/?/, '');
      const safeId = sanitizeSessionId(sessionId);
      const session = sessionMap.get(safeId);
      if (session) {
        const shareUrl = appDomain ? `${appDomain}/share/${s.share_token}` : `/share/${s.share_token}`;
        session.shares.push({
          id: s.id,
          shareToken: s.share_token,
          shareUrl,
          isActive: s.is_active,
          expiresAt: s.expires_at ? new Date(s.expires_at).toISOString() : null,
          allowDownloadImages: s.allow_download_images,
          allowDownloadFolder: s.allow_download_folder,
          watermarkEnabled: s.watermark_enabled,
          onlyFavorites: Boolean(s.only_favorites),
          createdAt: new Date(s.created_at).toISOString()
        });
      }
    }

    return Array.from(sessionMap.values()).sort((a, b) => 
      new Date(b.lastModifiedAt).getTime() - new Date(a.lastModifiedAt).getTime()
    );
  }

  /**
   * Cleans up/deletes temporary staging images when event is complete.
   */
  static async cleanupSession(sessionId: string): Promise<{ deletedPhotosCount: number; sessionId: string }> {
    const safeSessionId = sanitizeSessionId(sessionId);
    if (!safeSessionId) {
      throw new Error('Invalid or missing sessionId');
    }

    const folderPath = safeSessionId;
    const legacyPath = `staging/${safeSessionId}`;
    const sessionDir = path.join(STAGING_ROOT, safeSessionId);

    // 1. Get all media files belonging to this session
    const filesRes = await query(
      `SELECT id, file_name FROM media_files 
       WHERE folder_path = $1 OR folder_path LIKE $2 
          OR folder_path = $3 OR folder_path LIKE $4`,
      [folderPath, `${folderPath}/%`, legacyPath, `${legacyPath}/%`]
    );

    const deletedPhotosCount = filesRes.rows.length;

    // 2. Delete cached thumbnails and previews
    const dir1080 = path.join(CACHE_ROOT, '1080p');
    const dir480 = path.join(CACHE_ROOT, '480p');
    const dirWm = path.join(CACHE_ROOT, 'watermark_previews');

    const wmFilesById = new Map<string, string[]>();
    try {
      if (fs.existsSync(dirWm)) {
        const wmFiles = await fs.promises.readdir(dirWm);
        for (const wmF of wmFiles) {
          const sepIdx = wmF.indexOf('_');
          if (sepIdx > 0) {
            const mediaId = wmF.slice(0, sepIdx);
            const list = wmFilesById.get(mediaId) || [];
            list.push(wmF);
            wmFilesById.set(mediaId, list);
          }
        }
      }
    } catch {}

    await Promise.all(filesRes.rows.map(async (f) => {
      const id = f.id;
      await fs.promises.unlink(path.join(dir1080, `${id}.webp`)).catch(() => {});
      await fs.promises.unlink(path.join(dir480, `${id}.webp`)).catch(() => {});
      const wmMatches = wmFilesById.get(id);
      if (wmMatches) {
        await Promise.all(wmMatches.map(wmF => fs.promises.unlink(path.join(dirWm, wmF)).catch(() => {})));
      }
    }));

    // 3. Remove DB records
    await query(`DELETE FROM shared_folders WHERE folder_path = $1 OR folder_path LIKE $2`, [folderPath, `${folderPath}/%`]);
    await query(`DELETE FROM folder_settings WHERE folder_path = $1 OR folder_path LIKE $2`, [folderPath, `${folderPath}/%`]);
    await query(`DELETE FROM media_files WHERE folder_path = $1 OR folder_path LIKE $2`, [folderPath, `${folderPath}/%`]);

    // 4. Remove physical files and directory from STAGING_ROOT
    if (fs.existsSync(sessionDir)) {
      await fs.promises.rm(sessionDir, { recursive: true, force: true });
    }

    // 5. Invalidate caches
    invalidateShareCache();
    try {
      await deleteKeysByPattern('folder_dirs_v2:*');
      await deleteKeysByPattern('share:dirs:*');
      await redis.del('cache:staging:folders');
    } catch {}

    return {
      deletedPhotosCount,
      sessionId: safeSessionId
    };
  }

  private static burstClusterTimers = new Map<string, NodeJS.Timeout>();
  private static burstClusterInFlight = new Map<string, Promise<void>>();
  private static pendingBurstClusterFolders = new Set<string>();
  private static burstClusteringMutex: Promise<void> = Promise.resolve();

  /**
   * Debounced burst clustering trigger so rapid consecutive uploads are clustered together.
   */
  static scheduleBurstClustering(folderPath: string) {
    const existing = this.burstClusterTimers.get(folderPath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.burstClusterTimers.delete(folderPath);
      this.evaluateBurstsForFolder(folderPath).catch(err => {
        console.warn('[Staging] Burst clustering error for %s: %s', String(folderPath), String(err?.message));
      });
    }, 1000);

    this.burstClusterTimers.set(folderPath, timer);
  }

  /**
   * Evaluate burst sequences for any folder (staging or normal gallery).
   * Groups photos within Δt ≤ 2.2s, but splits if face count changes (new people joining).
   * Calculates sharpness and face clarity scores to pick the best hero shot automatically.
   */
  static async evaluateBurstsForFolder(folderPath: string): Promise<void> {
    const cleanFolderPath = cleanFolderPathValue(folderPath);
    if (!cleanFolderPath) return;

    const inFlight = this.burstClusterInFlight.get(cleanFolderPath);
    if (inFlight) {
      this.pendingBurstClusterFolders.add(cleanFolderPath);
      await inFlight;
      return;
    }

    const run = this.burstClusteringMutex.then(async () => {
      do {
        this.pendingBurstClusterFolders.delete(cleanFolderPath);
        await this.evaluateBurstsForFolderOnce(cleanFolderPath);
      } while (this.pendingBurstClusterFolders.delete(cleanFolderPath));
    });
    this.burstClusterInFlight.set(cleanFolderPath, run);
    this.burstClusteringMutex = run.then(() => undefined, () => undefined);

    try {
      await run;
    } finally {
      if (this.burstClusterInFlight.get(cleanFolderPath) === run) {
        this.burstClusterInFlight.delete(cleanFolderPath);
      }
    }
  }

  private static async evaluateBurstsForFolderOnce(cleanFolderPath: string): Promise<void> {
    // Fetch all photos in this folder along with visual search embeddings
    const res = await query(
      `SELECT m.id, m.file_name, m.folder_path, m.exif_json, m.created_at, m.burst_group_id, m.is_hero, m.quality_score,
              COALESCE(m.face_count, (SELECT COUNT(*)::int FROM face_embeddings WHERE media_id = m.id), 0) AS face_count,
              s.embedding::text as embedding
       FROM media_files m
       LEFT JOIN smart_search_embeddings s ON s.media_id = m.id
       WHERE m.folder_path = $1 OR m.folder_path = $2
       ORDER BY m.file_name ASC`,
      [cleanFolderPath, `staging/${cleanFolderPath}`]
    );

    const photos = res.rows;
    if (photos.length <= 1) return;

    // Helper to get epoch timestamp from photo
    const parseTime = (row: any): number => {
      const exif = row.exif_json;
      if (exif) {
        const dtStr = exif.DateTimeOriginal || exif.CreateDate || exif.ModifyDate || exif.timestamp;
        if (dtStr) {
          const parsed = Date.parse(dtStr);
          if (!isNaN(parsed)) return parsed;
        }
      }
      // Fallback: check filename for timestamp e.g. KM-20261026-152951-00031-DSC08372.jpg
      const match = row.file_name.match(/(\d{4})[-_]?(\d{2})[-_]?(\d{2})[-_](\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
      if (match) {
        const [_, y, m, d, hh, mm, ss] = match;
        const parsed = Date.UTC(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10), parseInt(hh, 10), parseInt(mm, 10), parseInt(ss, 10));
        if (!isNaN(parsed)) return parsed;
      }
      return new Date(row.created_at).getTime();
    };

    // Sort photos accurately by captured time
    photos.sort((a: any, b: any) => {
      const ta = parseTime(a);
      const tb = parseTime(b);
      if (ta !== tb) return ta - tb;
      return a.file_name.localeCompare(b.file_name);
    });

    const parseVec = (str: string | null): Float32Array | null => {
      if (!str) return null;
      try {
        return new Float32Array(JSON.parse(str));
      } catch {
        return null;
      }
    };

    const cosineSim = (a: Float32Array | null, b: Float32Array | null): number => {
      if (!a || !b) return 0;
      let dot = 0;
      for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
      return dot;
    };

    photos.forEach((p: any) => {
      p.vec = parseVec(p.embedding);
    });

    // Cluster photos into bursts and similar pose sequences
    const clusters: Array<typeof photos> = [];
    let currentCluster: typeof photos = [photos[0]];

    for (let i = 1; i < photos.length; i++) {
      const prev = photos[i - 1];
      const curr = photos[i];

      const dt = Math.abs(parseTime(curr) - parseTime(prev));
      const prevFaces = Number(prev.face_count || 0);
      const currFaces = Number(curr.face_count || 0);

      // Guardrails:
      // 1. Must maintain composition (never stack if someone stepped in or out)
      const isSameComposition = prevFaces === currFaces;

      // 2. Either rapid burst (Δt ≤ 3.0s) OR photoshoot take sequence (Δt ≤ 28s with high visual similarity)
      const isFastBurst = dt <= 3000;
      const sim = cosineSim(prev.vec, curr.vec);
      const anchorSim = cosineSim(currentCluster[0].vec, curr.vec);
      const isVisualSequence = dt <= 28000 && (sim >= 0.75 || anchorSim >= 0.75);

      if (isSameComposition && (isFastBurst || isVisualSequence)) {
        currentCluster.push(curr);
      } else {
        clusters.push(currentCluster);
        currentCluster = [curr];
      }
    }
    if (currentCluster.length > 0) {
      clusters.push(currentCluster);
    }

    // Process clusters
    for (const cluster of clusters) {
      if (cluster.length === 1) {
        const single = cluster[0];
        if (single.burst_group_id !== null || single.is_hero !== true) {
          await query(
            `UPDATE media_files SET burst_group_id = NULL, is_hero = true WHERE id = $1`,
            [single.id]
          );
        }
        continue;
      }

      // Group of 2 or more: Burst detected!
      // Reuse existing burst_group_id if one of the photos already has one
      const existingGroupId = cluster.find((p: any) => p.burst_group_id)?.burst_group_id || crypto.randomUUID();

      // Check if user has already manually chosen a hero in this cluster
      const manuallyPickedHero = cluster.find((p: any) => p.is_hero === true && p.burst_group_id === existingGroupId);

      // Calculate quality scores for each photo in the cluster
      const scoredPhotos: Array<{ id: string; score: number; faceCount: number }> = [];

      for (const photo of cluster) {
        let score = 50; // base score

        // 1. Focus sharpness using Laplacian variance on preview / 480p thumbnail
        try {
          const cacheRootPrefix = path.resolve(CACHE_ROOT) + path.sep;
          const mediaRootPrefix = path.resolve(MEDIA_ROOT) + path.sep;
          const stagingRootPrefix = path.resolve(STAGING_ROOT) + path.sep;
          const safePhotoId = path.basename(photo.id);
          const thumb480 = path.resolve(CACHE_ROOT, '480p', `${safePhotoId}.webp`);
          const fullPath = path.resolve(resolveMediaFullPath(photo.folder_path || cleanFolderPath, photo.file_name));
          const safeThumb = (thumb480.startsWith(cacheRootPrefix) && fs.existsSync(thumb480)) ? thumb480 : null;
          let safeMedia: string | null = null;
          if (fullPath.startsWith(mediaRootPrefix)) {
            if (fs.existsSync(fullPath)) safeMedia = fullPath;
          } else if (fullPath.startsWith(stagingRootPrefix)) {
            if (fs.existsSync(fullPath)) safeMedia = fullPath;
          }
          const targetToAnalyze = safeThumb || safeMedia;

          if (targetToAnalyze) {
            const sharpModule = await import('sharp');
            const sharp = sharpModule.default || sharpModule;
            const stats = await sharp(targetToAnalyze)
              .resize(480, 480, { fit: 'inside' })
              .greyscale()
              .convolve({
                width: 3,
                height: 3,
                kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0]
              })
              .stats();
            const sharpness = stats.channels[0]?.stdev || 0;
            score += Math.min(40, sharpness * 2);

            // 2. Face clarity & gaze/focus bonus (per-face sharpness)
            const facesRes = await query(
              `SELECT bounding_box FROM face_embeddings WHERE media_id = $1`,
              [photo.id]
            );
            if (facesRes.rows.length > 0) {
              score += 10;
              let totalFaceSharpness = 0;
              let analyzedFaces = 0;

              for (const fRow of facesRes.rows) {
                const bb = fRow.bounding_box;
                if (bb && typeof bb.x1 === 'number' && typeof bb.x2 === 'number') {
                  const left = Math.max(0, Math.floor(bb.x1));
                  const top = Math.max(0, Math.floor(bb.y1));
                  const width = Math.max(1, Math.floor(bb.x2 - bb.x1));
                  const height = Math.max(1, Math.floor(bb.y2 - bb.y1));

                  try {
                    const faceStats = await sharp(targetToAnalyze)
                      .extract({ left, top, width, height })
                      .greyscale()
                      .convolve({
                        width: 3,
                        height: 3,
                        kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0]
                      })
                      .stats();
                    totalFaceSharpness += faceStats.channels[0]?.stdev || 0;
                    analyzedFaces++;
                  } catch {}
                }
              }

              if (analyzedFaces > 0) {
                const avgFaceSharpness = totalFaceSharpness / analyzedFaces;
                score += Math.min(25, avgFaceSharpness * 1.5);
              }
            }
          }
        } catch {}

        const faces = Number(photo.face_count || 0);
        scoredPhotos.push({ id: photo.id, score, faceCount: faces });
      }

      // Determine hero
      let heroId: string;
      if (manuallyPickedHero) {
        heroId = manuallyPickedHero.id;
      } else {
        scoredPhotos.sort((a, b) => b.score - a.score);
        heroId = scoredPhotos[0].id;
      }

      // Update media records
      for (const item of scoredPhotos) {
        const isHero = item.id === heroId;
        await query(
          `UPDATE media_files 
           SET burst_group_id = $1, is_hero = $2, quality_score = $3, face_count = $4 
           WHERE id = $5`,
          [existingGroupId, isHero, item.score, item.faceCount, item.id]
        );
      }
    }
  }

  /**
   * Evaluate burst sequences for all subfolders under a root folder recursively.
   */
  static async evaluateBurstsRecursively(folderPath: string): Promise<void> {
    const cleanFolder = cleanFolderPathValue(folderPath);
    const folderRes = await query(
      `SELECT DISTINCT folder_path FROM media_files WHERE folder_path = $1 OR folder_path LIKE $2`,
      [cleanFolder, `${cleanFolder}/%`]
    );
    for (const row of folderRes.rows) {
      await StagingService.evaluateBurstsForFolder(row.folder_path);
    }
  }

  /**
   * Fetch all peer photos in a burst group.
   */
  static async getAlternates(mediaId: string, photographer?: any): Promise<any[]> {
    const mediaRes = await query(`SELECT id, burst_group_id, folder_path FROM media_files WHERE id = $1`, [mediaId]);
    if (mediaRes.rows.length === 0) return [];
    const current = mediaRes.rows[0];
    if (photographer && !ScopeSecurity.isPathAllowed(current.folder_path, photographer.scopes)) {
      throw new Error(`Forbidden: Media in folder '${current.folder_path}' is outside your allowed scopes`);
    }

    if (!current.burst_group_id) {
      const single = await query(
        `SELECT id, folder_path, file_name, mime_type, size_bytes, blurhash, exif_json, 
                has_1080p, has_thumbnail, created_at, updated_at, img_width, img_height, is_staged,
                burst_group_id, is_hero, quality_score, face_count, is_favorite, 1 as burst_count
         FROM media_files WHERE id = $1`,
        [mediaId]
      );
      return single.rows;
    }

    const peers = await query(
      `SELECT id, folder_path, file_name, mime_type, size_bytes, blurhash, exif_json, 
              has_1080p, has_thumbnail, created_at, updated_at, img_width, img_height, is_staged,
              burst_group_id, is_hero, quality_score, face_count, is_favorite,
              CASE 
                WHEN media_files.burst_group_id IS NOT NULL THEN (
                  SELECT COUNT(*)::int 
                  FROM media_files b 
                  WHERE b.burst_group_id = media_files.burst_group_id
                )
                ELSE 1 
              END as burst_count
       FROM media_files 
       WHERE burst_group_id = $1 
       ORDER BY is_hero DESC, COALESCE((exif_json->>'DateTimeOriginal')::timestamp, created_at) ASC, file_name ASC`,
      [current.burst_group_id]
    );
    return peers.rows;
  }

  /**
   * Promote a specific photo to become the primary Hero of its burst group.
   */
  static async setHero(mediaId: string, photographer?: any): Promise<{ success: boolean; heroId: string; burstGroupId: string | null }> {
    const mediaRes = await query(`SELECT id, burst_group_id, folder_path FROM media_files WHERE id = $1`, [mediaId]);
    if (mediaRes.rows.length === 0) {
      throw new Error('Media not found');
    }
    const current = mediaRes.rows[0];
    if (photographer && !ScopeSecurity.isPathAllowed(current.folder_path, photographer.scopes)) {
      throw new Error(`Forbidden: Media in folder '${current.folder_path}' is outside your allowed scopes`);
    }
    if (!current.burst_group_id) {
      await query(`UPDATE media_files SET is_hero = true WHERE id = $1`, [mediaId]);
      return { success: true, heroId: mediaId, burstGroupId: null };
    }

    await query(`UPDATE media_files SET is_hero = false WHERE burst_group_id = $1`, [current.burst_group_id]);
    await query(`UPDATE media_files SET is_hero = true WHERE id = $1`, [mediaId]);

    return { success: true, heroId: mediaId, burstGroupId: current.burst_group_id };
  }

  /**
   * Toggle visibility (is_hero) of an alternate photo in a burst group.
   */
  static async toggleVisibility(mediaId: string, show?: boolean, photographer?: any): Promise<{ success: boolean; mediaId: string; is_hero: boolean; burstGroupId: string | null }> {
    const mediaRes = await query(`SELECT id, burst_group_id, folder_path, is_hero FROM media_files WHERE id = $1`, [mediaId]);
    if (mediaRes.rows.length === 0) {
      throw new Error('Media not found');
    }
    const current = mediaRes.rows[0];
    if (photographer && !ScopeSecurity.isPathAllowed(current.folder_path, photographer.scopes)) {
      throw new Error(`Forbidden: Media in folder '${current.folder_path}' is outside your allowed scopes`);
    }
    const newIsHero = typeof show === 'boolean' ? show : !current.is_hero;

    await query(`UPDATE media_files SET is_hero = $1 WHERE id = $2`, [newIsHero, mediaId]);

    return {
      success: true,
      mediaId,
      is_hero: newIsHero,
      burstGroupId: current.burst_group_id || null
    };
  }

  /**
   * Toggles or sets favorite status for a media item in staging.
   * Enforces photographer folder scope security.
   */
  static async toggleFavorite(
    mediaId: string,
    isFavorite?: boolean,
    photographer?: any
  ): Promise<{ success: boolean; id: string; is_favorite: boolean }> {
    const mediaRes = await query(`SELECT id, folder_path, is_favorite FROM media_files WHERE id = $1`, [mediaId]);
    if (mediaRes.rows.length === 0) {
      throw new Error('Media file not found');
    }
    const media = mediaRes.rows[0];
    if (photographer && !ScopeSecurity.isPathAllowed(media.folder_path, photographer.scopes)) {
      throw new Error(`Forbidden: Media in folder '${media.folder_path}' is outside your allowed scopes`);
    }

    const currentFav = media.is_favorite ?? false;
    const nextFav = typeof isFavorite === 'boolean' ? isFavorite : !currentFav;
    await query(`UPDATE media_files SET is_favorite = $1, updated_at = NOW() WHERE id = $2`, [nextFav, mediaId]);
    return { success: true, id: mediaId, is_favorite: nextFav };
  }

  /**
   * Prunes orphaned chunked upload directories (.chunks) and temporary upload buffers (.tmp)
   * older than maxAgeMs to prevent disk bloat from permanently disconnected photographers.
   */
  static async cleanupStaleTempUploads(maxAgeMs: number = 48 * 60 * 60 * 1000): Promise<{ removedChunks: number; removedTmp: number }> {
    const cutoff = Date.now() - maxAgeMs;
    let removedChunks = 0;
    let removedTmp = 0;

    const chunksRoot = path.join(STAGING_ROOT, '.chunks');
    const chunkEntries = await fs.promises.readdir(chunksRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of chunkEntries) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(chunksRoot, entry.name);
      try {
        const st = await fs.promises.stat(dirPath);
        if (st.mtimeMs < cutoff) {
          await fs.promises.rm(dirPath, { recursive: true, force: true });
          removedChunks++;
        }
      } catch {}
    }

    const tmpRoot = path.join(STAGING_ROOT, '.tmp');
    const tmpEntries = await fs.promises.readdir(tmpRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of tmpEntries) {
      const itemPath = path.join(tmpRoot, entry.name);
      try {
        const st = await fs.promises.stat(itemPath);
        if (st.mtimeMs < cutoff) {
          await fs.promises.rm(itemPath, { recursive: true, force: true });
          removedTmp++;
        }
      } catch {}
    }

    return { removedChunks, removedTmp };
  }
}
