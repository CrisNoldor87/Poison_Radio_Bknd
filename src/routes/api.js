import { Router } from 'express';
import { parseByteRange } from '../utils/rangeParser.js';
import { DriveConfigError, TrackNotFoundError } from '../services/driveService.js';

const FILE_ID_PATTERN = /^[a-zA-Z0-9_-]{5,128}$/;

function mapUpstreamError(err) {
  if (err instanceof DriveConfigError || err instanceof TrackNotFoundError) {
    return { status: err.statusCode, message: err.message };
  }

  const statusCode = err?.code || err?.response?.status;
  const reason = err?.errors?.[0]?.reason || '';

  if (statusCode === 404) {
    return { status: 404, message: 'Archivo no encontrado en Google Drive.' };
  }
  if (statusCode === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
    return {
      status: 429,
      message: 'Límite de peticiones de Google Drive alcanzado temporalmente. Intenta de nuevo en unos segundos.',
    };
  }
  if (reason === 'accessNotConfigured') {
    return {
      status: 503,
      message:
        'Google Drive API no está habilitada en tu proyecto de Google Cloud. Habilítala en Google Cloud Console y reintenta.',
    };
  }
  if (statusCode === 401 || statusCode === 403) {
    return {
      status: 403,
      message: 'La cuenta de servicio no tiene permisos de lectura sobre la carpeta o archivo de Google Drive.',
    };
  }

  return {
    status: 502,
    message: 'Error de comunicación con Google Drive API.',
  };
}

export function createApiRouter(driveService) {
  const router = Router();

  router.get('/health', (_req, res) => {
    const driveStatus = driveService.getConfigurationStatus();
    res.json({
      status: 'ok',
      service: 'poison-radio-bknd',
      driveConfigured: driveStatus.configured,
      missingConfig: driveStatus.missing,
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/tracks', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
      const genreFilter = typeof req.query.genre === 'string' ? req.query.genre.trim().toLowerCase() : '';
      const { tracks, genres, cached } = await driveService.listTracks({ forceRefresh });

      const filteredTracks = genreFilter
        ? tracks.filter((track) => (track.genre || '').toLowerCase() === genreFilter)
        : tracks;

      res.setHeader('Cache-Control', 'no-cache');
      res.json({
        count: filteredTracks.length,
        cached,
        genres,
        tracks: filteredTracks,
      });
    } catch (err) {
      const mapped = mapUpstreamError(err);
      const body = { error: mapped.message };
      if (err instanceof DriveConfigError) {
        body.code = 'DRIVE_NOT_CONFIGURED';
        body.missing = driveService.getConfigurationStatus().missing;
      }
      res.status(mapped.status).json(body);
    }
  });

  router.head('/stream/:fileId', async (req, res) => {
    const { fileId } = req.params;
    if (!FILE_ID_PATTERN.test(fileId)) {
      return res.status(400).end();
    }

    try {
      const metadata = await driveService.getTrackMetadata(fileId);
      res.setHeader('Content-Type', metadata.mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (metadata.size > 0) {
        res.setHeader('Content-Length', String(metadata.size));
      }
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).end();
    } catch (err) {
      const mapped = mapUpstreamError(err);
      return res.status(mapped.status).end();
    }
  });

  router.get('/stream/:fileId', async (req, res) => {
    const { fileId } = req.params;
    if (!FILE_ID_PATTERN.test(fileId)) {
      return res.status(400).json({ error: 'Identificador de archivo inválido.' });
    }

    try {
      const metadata = await driveService.getTrackMetadata(fileId);
      const totalSize = metadata.size;
      const incomingRange = req.headers.range;

      // Si llega header Range, validamos y preparamos respuesta 206 Partial Content
      if (incomingRange) {
        const parsedRange = parseByteRange(incomingRange, totalSize);

        if (!parsedRange || !parsedRange.valid) {
          if (totalSize > 0) {
            res.setHeader('Content-Range', `bytes */${totalSize}`);
          }
          return res.status(416).json({
            error: parsedRange?.reason || 'Rango de bytes no satisfacible.',
          });
        }

        const { start, end } = parsedRange;
        const chunkLength = end - start + 1;
        const upstreamRangeHeader = `bytes=${start}-${end}`;

        const { stream } = await driveService.getTrackStream(fileId, upstreamRangeHeader);

        res.status(206);
        res.setHeader('Content-Type', metadata.mimeType);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(chunkLength));
        res.setHeader('Cache-Control', 'private, max-age=300');

        return pipeDriveStream(stream, req, res);
      }

      // Sin header Range: transmitimos el archivo completo con 200 OK y Accept-Ranges
      const { stream } = await driveService.getTrackStream(fileId);

      res.status(200);
      res.setHeader('Content-Type', metadata.mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (totalSize > 0) {
        res.setHeader('Content-Length', String(totalSize));
      }
      res.setHeader('Cache-Control', 'private, max-age=300');

      return pipeDriveStream(stream, req, res);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return undefined;
      }
      const mapped = mapUpstreamError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  return router;
}

function pipeDriveStream(stream, req, res) {
  const destroyUpstream = () => {
    if (stream && !stream.destroyed) {
      stream.destroy();
    }
  };

  req.on('aborted', destroyUpstream);
  res.on('close', destroyUpstream);

  stream.on('error', (err) => {
    destroyUpstream();
    if (!res.headersSent) {
      res.status(502).json({ error: 'Interrupción al recibir el stream de audio.' });
    } else if (!res.writableEnded) {
      res.destroy(err);
    }
  });

  stream.pipe(res);
}
