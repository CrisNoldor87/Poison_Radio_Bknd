import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { createDriveService } from './services/driveService.js';
import { createAuthService } from './services/authService.js';
import { createClipsService } from './services/clipsService.js';
import { createBroadcastService } from './services/broadcastService.js';
import { createApiRouter } from './routes/api.js';
import { createAdminRouter } from './routes/admin.js';

export function createApp(config, options = {}) {
  const app = express();
  app.disable('x-powered-by');

  const driveService = options.driveService || createDriveService(config);
  const authService = options.authService || createAuthService(config);
  const clipsService = options.clipsService || createClipsService(config);
  const broadcastService =
    options.broadcastService ||
    createBroadcastService({
      driveService,
      clipsService,
      timeZone: config.broadcastTimezone,
    });

  app.locals.services = {
    driveService,
    authService,
    clipsService,
    broadcastService,
  };

  const allowedOrigins = config.corsOrigins || ['http://localhost:5173'];
  const allowAllOrigins = allowedOrigins.includes('*');

  const isOriginAllowed = (origin) => {
    if (!origin || allowAllOrigins) {
      return true;
    }
    return allowedOrigins.some((allowed) => {
      if (allowed === origin) {
        return true;
      }
      // Permite patrones comodín como https://*.vercel.app si se configuran en CORS_ORIGIN
      if (allowed.includes('*')) {
        const regexStr = `^${allowed
          .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '[^.]+')}$`;
        return new RegExp(regexStr, 'i').test(origin);
      }
      return false;
    });
  };

  // Los streams públicos de audio (/api/stream/* y /api/clips/*/stream) aceptan CORS
  // para que <audio crossOrigin="anonymous"> y el ecualizador Web Audio funcionen sin bloqueos.
  app.use((req, res, next) => {
    const isPublicAudioStream =
      (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') &&
      (/^\/api\/stream\/[^/]+$/.test(req.path) || /^\/api\/clips\/[^/]+\/stream$/.test(req.path));

    if (isPublicAudioStream) {
      const origin = req.headers.origin;
      if (origin && isOriginAllowed(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      } else {
        res.setHeader('Access-Control-Allow-Origin', '*');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Range, Accept-Ranges, Content-Length, Content-Type'
      );
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
      return next();
    }

    return cors({
      origin(origin, callback) {
        if (isOriginAllowed(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`Origen no permitido por CORS: ${origin}`));
      },
      methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Range', 'Content-Type', 'Accept', 'Authorization'],
      exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Type'],
    })(req, res, next);
  });

  if (config.nodeEnv !== 'test') {
    app.use(morgan('dev'));
  }

  app.use(express.json());

  app.get('/', (_req, res) => {
    res.json({
      name: 'Schizoid Radio Backend',
      endpoints: {
        health: '/api/health',
        tracks: '/api/tracks',
        broadcastNow: '/api/broadcast/now',
        broadcastEvents: '/api/broadcast/events',
        stream: '/api/stream/:fileId',
        clipStream: '/api/clips/:clipId/stream',
        adminLogin: '/api/admin/login',
        adminClips: '/api/admin/clips',
      },
    });
  });

  app.use('/api', createApiRouter({ driveService, clipsService, broadcastService }));
  app.use('/api/admin', createAdminRouter({ authService, clipsService, broadcastService }));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Ruta no encontrada.' });
  });

  app.use((err, _req, res, _next) => {
    if (err?.message?.startsWith('Origen no permitido por CORS')) {
      return res.status(403).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Error interno del servidor.' });
  });

  return app;
}
