import { Router } from 'express';
import multer from 'multer';
import {
  CLIP_CATEGORIES,
  CLIP_CATEGORY_LABELS,
  ClipNotFoundError,
  ClipValidationError,
} from '../services/clipsService.js';
import { mapUpstreamError } from './api.js';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB por grabación

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

function handleAdminError(res, err) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: 'El archivo excede el tamaño máximo permitido de 25 MB.',
      });
    }
    return res.status(400).json({ error: `Error al recibir archivo: ${err.message}` });
  }

  if (err instanceof ClipValidationError || err instanceof ClipNotFoundError) {
    return res.status(err.statusCode).json({ error: err.message });
  }

  const mapped = mapUpstreamError(err);
  return res.status(mapped.status).json({ error: mapped.message });
}

export function createAdminRouter({ authService, clipsService, broadcastService }) {
  const router = Router();

  router.post('/login', (req, res) => {
    const { username, password } = req.body || {};
    if (!authService.validateCredentials(username, password)) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }

    const session = authService.issueToken(username.trim());
    return res.json(session);
  });

  router.get('/me', authService.requireAdmin, (req, res) => {
    res.json({
      authenticated: true,
      user: req.admin,
    });
  });

  router.get('/clips', authService.requireAdmin, (_req, res) => {
    const clips = clipsService.listClips();
    const broadcastSettings = clipsService.getBroadcastSettings();
    res.json({
      count: clips.length,
      categories: CLIP_CATEGORIES.map((id) => ({
        id,
        label: CLIP_CATEGORY_LABELS[id],
      })),
      broadcastSettings,
      clips,
    });
  });

  router.post(
    '/clips',
    authService.requireAdmin,
    (req, res, next) => {
      upload.single('file')(req, res, (err) => {
        if (err) {
          return handleAdminError(res, err);
        }
        return next();
      });
    },
    (req, res) => {
      try {
        if (!req.file) {
          throw new ClipValidationError('Debes seleccionar un archivo de audio para subir.');
        }

        const clip = clipsService.createClip({
          fileBuffer: req.file.buffer,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          size: req.file.size,
          title: req.body?.title,
          category: req.body?.category,
          durationSeconds: req.body?.durationSeconds,
          enabled: req.body?.enabled !== 'false',
          notes: req.body?.notes,
        });

        return res.status(201).json({ clip });
      } catch (err) {
        return handleAdminError(res, err);
      }
    }
  );

  router.patch('/clips/:clipId', authService.requireAdmin, (req, res) => {
    try {
      const clip = clipsService.updateClip(req.params.clipId, req.body || {});
      return res.json({ clip });
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  router.delete('/clips/:clipId', authService.requireAdmin, (req, res) => {
    try {
      const removed = clipsService.deleteClip(req.params.clipId);
      return res.json({ deleted: removed });
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  router.get('/broadcast/state', authService.requireAdmin, async (_req, res) => {
    try {
      const state = await broadcastService.getNowState({ includeAdminDetails: true });
      return res.json({ state });
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  router.get('/broadcast/config', authService.requireAdmin, (_req, res) => {
    res.json({
      broadcastSettings: clipsService.getBroadcastSettings(),
      status: broadcastService.getStatusSummary(),
    });
  });

  router.patch('/broadcast/config', authService.requireAdmin, async (req, res) => {
    try {
      const result = await broadcastService.updateConfig(req.body || {});
      return res.json(result);
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  router.post('/broadcast/skip', authService.requireAdmin, async (_req, res) => {
    try {
      const state = await broadcastService.skipCurrent();
      return res.json({ state });
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  router.post('/broadcast/trigger-clip', authService.requireAdmin, async (req, res) => {
    try {
      const { clipId, mode } = req.body || {};
      if (!clipId || typeof clipId !== 'string') {
        throw new ClipValidationError('Debes indicar clipId.');
      }
      const normalizedMode = mode === 'now' ? 'now' : 'next';
      const state = await broadcastService.triggerClip(clipId.trim(), normalizedMode);
      return res.json({ state });
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  router.post('/broadcast/refresh-library', authService.requireAdmin, async (_req, res) => {
    try {
      const state = await broadcastService.refreshLibrary();
      return res.json({ state });
    } catch (err) {
      return handleAdminError(res, err);
    }
  });

  return router;
}
