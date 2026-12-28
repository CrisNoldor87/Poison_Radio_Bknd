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
    });

  app.locals.services = {
    driveService,
    authService,
    clipsService,
    broadcastService,
  };

  const allowedOrigins = config.corsOrigins || ['http://localhost:5173'];
  const allowAllOrigins = allowedOrigins.includes('*');

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowAllOrigins || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`Origen no permitido por CORS: ${origin}`));
      },
      methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Range', 'Content-Type', 'Accept', 'Authorization'],
      exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Type'],
    })
  );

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
