import { app } from './app';
import { logger } from './utils/logger';
// Ensure worker is imported so it starts processing
import './queue';
// Ensure cron starts
import './cron/periodicScanner';
import './cron/analyticsCron';
import './cron/backupCron';

import fs from 'fs';
import path from 'path';

logger.info('Server starting up');

const crashLog = path.join(process.cwd(), 'logs', 'crash.log');

process.on('uncaughtException', (err) => {
  const line = `[${new Date().toISOString()}] CRASH uncaughtException: ${err.stack || err.message}\n`;
  fs.appendFileSync(crashLog, line);
  console.error(line);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const line = `[${new Date().toISOString()}] CRASH unhandledRejection: ${String(reason)}\n`;
  fs.appendFileSync(crashLog, line);
  console.error(line);
  process.exit(1);
});

import { fork } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3000', 10);

const start = async () => {
  try {
    if (process.env.IS_WORKER === 'true') {
      console.log('Background worker process initialized.');
      import('sharp').then(sharp => {
        sharp.default.cache(false);
        console.log('Disabled sharp cache for worker to prevent memory leaks.');
      }).catch(() => {});
      // Keep worker process alive
      process.on('SIGTERM', () => process.exit(0));
    } else {
      if (process.env.DISABLE_API !== 'true') {
        await app.listen({ port: PORT, host: '0.0.0.0' });
        app.log.info(`Server listening on port ${PORT}`);
        logger.info(`Server started on port ${PORT}`);

        // Initialize CacheTracker in the background
        import('./modules/media/cacheTracker.service').then(({ CacheTrackerService }) => {
          CacheTrackerService.ensureInitialized().catch(() => {});
        }).catch(() => {});

        // Initialize GeoIP database & auto-updater in the background
        import('./utils/geoIp').then(({ initGeoIp }) => {
          initGeoIp().catch(err => {
            logger.error('[GeoIP] Failed to initialize GeoIP', { error: err?.message });
          });
        }).catch(() => {});

        // Pre-warm CLIP text model for Smart Search in the background
        import('./modules/ml/smartSearch.service').then(({ SmartSearchService }) => {
          SmartSearchService.preloadModel().catch(err => {
            logger.warn('[SmartSearchService] Failed to pre-warm CLIP model', { error: err?.message });
          });
        }).catch(() => {});
      } else {
        logger.info(`API disabled via DISABLE_API=true. Running worker orchestrator only.`);
      }
      
      const mlConcurrency = '1'; // ML models take tons of RAM, keep it strictly to 1

      let workerProc: ReturnType<typeof fork> | null = null;
      let isShuttingDown = false;

      
      // Listen for kill signals from the API
      const { redis } = await import('./config/redis');
      const sub = redis.duplicate();
      sub.subscribe('worker:control');
      sub.on('message', (channel, message) => {
        if (channel === 'worker:control' && message === 'kill') {
          console.log('Received remote kill signal via Redis! Terminating worker process to abort jobs...');
          if (workerProc) {
            workerProc.kill('SIGKILL');
          }
        }
      });
      
      const spawnWorker = () => {
        if (isShuttingDown || process.env.DISABLE_WORKER === 'true') {
          if (process.env.DISABLE_WORKER === 'true') {
            console.log('Worker disabled via DISABLE_WORKER=true');
          }
          return;
        }
        console.log(`Forking background worker process...`);
        workerProc = fork(__filename, [], {
          env: { 
            ...process.env, 
            IS_WORKER: 'true',
            SCANNER_CONCURRENCY: process.env.SCANNER_CONCURRENCY || '1', 
            METADATA_CONCURRENCY: process.env.METADATA_CONCURRENCY || '1',
            THUMBNAIL_CONCURRENCY: process.env.THUMBNAIL_CONCURRENCY || '1',
            VIDEO_CONCURRENCY: process.env.VIDEO_CONCURRENCY || '1',
            SMART_SEARCH_CONCURRENCY: process.env.SMART_SEARCH_CONCURRENCY || mlConcurrency,
            FACE_DETECTION_CONCURRENCY: process.env.FACE_DETECTION_CONCURRENCY || mlConcurrency,
            FACIAL_RECOGNITION_CONCURRENCY: process.env.FACIAL_RECOGNITION_CONCURRENCY || '1', 
            FACE_THUMBNAIL_CONCURRENCY: process.env.FACE_THUMBNAIL_CONCURRENCY || '1'
          },
          execArgv: process.execArgv // preserve tsx loader in dev
        });

        workerProc.on('exit', (code, signal) => {
          if (isShuttingDown) return;
          console.warn(`Worker process exited with code ${code}, signal ${signal}. Respawning in 3 seconds...`);
          setTimeout(spawnWorker, 3000);
        });
      };

      spawnWorker();
      
      // Ensure worker is killed when main process exits
      process.on('exit', () => { isShuttingDown = true; workerProc?.kill(); });
      process.on('SIGINT', () => { isShuttingDown = true; workerProc?.kill(); process.exit(0); });
      process.on('SIGTERM', () => { isShuttingDown = true; workerProc?.kill(); process.exit(0); });
    }
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

start();
