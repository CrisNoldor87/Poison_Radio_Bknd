import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { createDriveService } from './services/driveService.js';
import { createApiRouter } from './routes/api.js';

export function createApp(config, options = {}) {
  const app = express();
  app.disable('x-powered-by');

  const driveService = options.driveService || createDriveService(config);

  const allowedOrigins = config.corsOrigins || ['http://localhost:5173'];
  const allowAllOrigins = allowedOrigins.includes('*');

  app.use(
    cors({
      origin(origin, callback) {
        // Permite peticiones sin Origin (por ejemplo curl, healthchecks o proxy mismo origen)
        if (!origin || allowAllOrigins || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`Origen no permitido por CORS: ${origin}`));
      },
      methods: ['GET', 'HEAD', 'OPTIONS'],
      allowedHeaders: ['Range', 'Content-Type', 'Accept'],
      exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Type'],
    })
  );

  if (config.nodeEnv !== 'test') {
    app.use(morgan('dev'));
  }

  app.use(express.json());

  app.get('/', (_req, res) => {
    res.json({
      name: 'Poison Radio Backend',
      endpoints: {
        health: '/api/health',
        tracks: '/api/tracks',
        stream: '/api/stream/:fileId',
      },
    });
  });

  app.use('/api', createApiRouter(driveService));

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
