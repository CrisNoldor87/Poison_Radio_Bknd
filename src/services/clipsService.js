import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveAudioMimeType } from './driveService.js';
import { SCHEDULE_24H_MODE } from '../utils/genreSchedule.js';

export const CLIP_CATEGORIES = ['connector', 'jingle', 'ad', 'utility'];

export const CLIP_CATEGORY_LABELS = {
  connector: 'Conector',
  jingle: 'Jingle / Identificador',
  ad: 'Publicidad',
  utility: 'Audio de utilidad',
};

const DEFAULT_BROADCAST_SETTINGS = {
  insertClipEveryNSongs: 2,
  enabledCategories: [...CLIP_CATEGORIES],
  activeGenre: SCHEDULE_24H_MODE,
  scheduleVersion: 2,
};

export class ClipNotFoundError extends Error {
  constructor(message = 'Grabación de radio no encontrada.') {
    super(message);
    this.name = 'ClipNotFoundError';
    this.statusCode = 404;
  }
}

export class ClipValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ClipValidationError';
    this.statusCode = 400;
  }
}

export function estimateAudioDurationSeconds(sizeBytes = 0, mimeType = '', isShortClip = false) {
  const bytesPerSecondByMime = {
    'audio/mpeg': 24_000,
    'audio/mp4': 18_000,
    'audio/aac': 18_000,
    'audio/ogg': 20_000,
    'audio/opus': 16_000,
    'audio/webm': 20_000,
    'audio/flac': 112_500,
    'audio/wav': 176_400,
  };

  const rate = bytesPerSecondByMime[mimeType] || 24_000;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return isShortClip ? 12 : 210;
  }

  const estimated = Math.round(sizeBytes / rate);
  if (isShortClip) {
    return Math.max(3, Math.min(600, estimated));
  }
  return Math.max(30, Math.min(3600, estimated));
}

function sanitizeExtension(originalName = '', mimeType = '') {
  const ext = path.extname(originalName).toLowerCase();
  if (/^\.[a-z0-9]{2,5}$/.test(ext)) {
    return ext;
  }
  const byMime = {
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/opus': '.opus',
    'audio/mp4': '.m4a',
    'audio/aac': '.aac',
    'audio/flac': '.flac',
    'audio/webm': '.webm',
  };
  return byMime[mimeType] || '.mp3';
}

function normalizeCategory(category) {
  const value = String(category || 'connector').trim().toLowerCase();
  return CLIP_CATEGORIES.includes(value) ? value : null;
}

function parseDuration(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return null;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num <= 0 || num > 3600) {
    return null;
  }
  return Math.round(num * 10) / 10;
}

export function createClipsService(config) {
  let storageDir = config.clipsStorageDir || path.join(os.tmpdir(), 'schizoid-radio-clips');
  let manifestPath = path.join(storageDir, 'manifest.json');

  function ensureStorageDir() {
    try {
      fs.mkdirSync(storageDir, { recursive: true });
    } catch {
      storageDir = path.join(os.tmpdir(), 'schizoid-radio-clips');
      manifestPath = path.join(storageDir, 'manifest.json');
      fs.mkdirSync(storageDir, { recursive: true });
    }
  }

  function readManifest() {
    ensureStorageDir();
    if (!fs.existsSync(manifestPath)) {
      return {
        clips: [],
        broadcastSettings: { ...DEFAULT_BROADCAST_SETTINGS },
      };
    }

    try {
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      const clips = Array.isArray(parsed.clips) ? parsed.clips : [];
      const settings = parsed.broadcastSettings || {};

      const rawActiveGenre =
        typeof settings.activeGenre === 'string' && settings.activeGenre.trim()
          ? settings.activeGenre.trim()
          : SCHEDULE_24H_MODE;
      const isLegacyUnmigrated = !settings.scheduleVersion || settings.scheduleVersion < 2;
      const resolvedActiveGenre =
        isLegacyUnmigrated && rawActiveGenre === 'ALL' ? SCHEDULE_24H_MODE : rawActiveGenre;

      return {
        clips,
        broadcastSettings: {
          insertClipEveryNSongs:
            Number.isInteger(settings.insertClipEveryNSongs) &&
            settings.insertClipEveryNSongs >= 0 &&
            settings.insertClipEveryNSongs <= 20
              ? settings.insertClipEveryNSongs
              : DEFAULT_BROADCAST_SETTINGS.insertClipEveryNSongs,
          enabledCategories: Array.isArray(settings.enabledCategories)
            ? settings.enabledCategories.filter((c) => CLIP_CATEGORIES.includes(c))
            : [...DEFAULT_BROADCAST_SETTINGS.enabledCategories],
          activeGenre: resolvedActiveGenre,
          scheduleVersion: 2,
        },
      };
    } catch {
      return {
        clips: [],
        broadcastSettings: { ...DEFAULT_BROADCAST_SETTINGS },
      };
    }
  }

  function writeManifest(manifest) {
    ensureStorageDir();
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  }

  function toPublicClip(clip) {
    return {
      id: clip.id,
      title: clip.title,
      category: clip.category,
      categoryLabel: CLIP_CATEGORY_LABELS[clip.category] || clip.category,
      fileName: clip.fileName,
      originalName: clip.originalName,
      mimeType: clip.mimeType,
      size: clip.size,
      durationSeconds: clip.durationSeconds,
      enabled: Boolean(clip.enabled),
      notes: clip.notes || '',
      createdAt: clip.createdAt,
      streamUrl: `/api/clips/${encodeURIComponent(clip.id)}/stream`,
    };
  }

  function listClips() {
    const manifest = readManifest();
    const existing = manifest.clips.filter((clip) =>
      fs.existsSync(path.join(storageDir, clip.storedFileName))
    );
    return existing
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(toPublicClip);
  }

  function getClipWithPath(clipId) {
    const manifest = readManifest();
    const found = manifest.clips.find((clip) => clip.id === clipId);
    if (!found) {
      throw new ClipNotFoundError();
    }
    const filePath = path.join(storageDir, found.storedFileName);
    if (!fs.existsSync(filePath)) {
      throw new ClipNotFoundError();
    }
    return {
      clip: toPublicClip(found),
      filePath,
    };
  }

  function createClip({
    fileBuffer,
    originalName,
    mimeType: uploadedMime,
    size,
    title,
    category,
    durationSeconds,
    enabled = true,
    notes = '',
  }) {
    if (!fileBuffer || !Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
      throw new ClipValidationError('Debes adjuntar un archivo de audio válido.');
    }

    const resolvedMime = resolveAudioMimeType(originalName, uploadedMime);
    if (!resolvedMime) {
      throw new ClipValidationError(
        'Formato no soportado. Usa archivos de audio (.mp3, .wav, .ogg, .m4a, .flac, .aac, .opus o .webm).'
      );
    }

    const normalizedCategory = normalizeCategory(category);
    if (!normalizedCategory) {
      throw new ClipValidationError(
        `Categoría inválida. Valores permitidos: ${CLIP_CATEGORIES.join(', ')}.`
      );
    }

    const cleanTitle =
      String(title || '').trim() ||
      path.basename(originalName || 'grabacion', path.extname(originalName || ''));
    const id = `clip_${crypto.randomBytes(6).toString('hex')}`;
    const ext = sanitizeExtension(originalName, resolvedMime);
    const storedFileName = `${id}${ext}`;

    ensureStorageDir();
    fs.writeFileSync(path.join(storageDir, storedFileName), fileBuffer);

    const parsedDuration =
      parseDuration(durationSeconds) ||
      estimateAudioDurationSeconds(size || fileBuffer.length, resolvedMime, true);

    const entry = {
      id,
      title: cleanTitle,
      category: normalizedCategory,
      storedFileName,
      fileName: storedFileName,
      originalName: originalName || storedFileName,
      mimeType: resolvedMime,
      size: size || fileBuffer.length,
      durationSeconds: parsedDuration,
      enabled: enabled === true || enabled === 'true' || enabled === '1',
      notes: String(notes || '').trim().slice(0, 280),
      createdAt: new Date().toISOString(),
    };

    const manifest = readManifest();
    manifest.clips.push(entry);
    writeManifest(manifest);

    return toPublicClip(entry);
  }

  function updateClip(clipId, patch = {}) {
    const manifest = readManifest();
    const index = manifest.clips.findIndex((clip) => clip.id === clipId);
    if (index === -1) {
      throw new ClipNotFoundError();
    }

    const current = manifest.clips[index];
    if (patch.title !== undefined) {
      const nextTitle = String(patch.title).trim();
      if (!nextTitle) {
        throw new ClipValidationError('El título no puede estar vacío.');
      }
      current.title = nextTitle;
    }

    if (patch.category !== undefined) {
      const normalized = normalizeCategory(patch.category);
      if (!normalized) {
        throw new ClipValidationError('Categoría inválida.');
      }
      current.category = normalized;
    }

    if (patch.enabled !== undefined) {
      current.enabled = Boolean(patch.enabled);
    }

    if (patch.notes !== undefined) {
      current.notes = String(patch.notes || '').trim().slice(0, 280);
    }

    if (patch.durationSeconds !== undefined) {
      const parsedDuration = parseDuration(patch.durationSeconds);
      if (parsedDuration) {
        current.durationSeconds = parsedDuration;
      }
    }

    manifest.clips[index] = current;
    writeManifest(manifest);

    return toPublicClip(current);
  }

  function deleteClip(clipId) {
    const manifest = readManifest();
    const index = manifest.clips.findIndex((clip) => clip.id === clipId);
    if (index === -1) {
      throw new ClipNotFoundError();
    }

    const [removed] = manifest.clips.splice(index, 1);
    writeManifest(manifest);

    const filePath = path.join(storageDir, removed.storedFileName);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    return toPublicClip(removed);
  }

  function getBroadcastSettings() {
    return readManifest().broadcastSettings;
  }

  function updateBroadcastSettings(patch = {}) {
    const manifest = readManifest();
    const next = { ...manifest.broadcastSettings };

    if (patch.insertClipEveryNSongs !== undefined) {
      const num = Number.parseInt(patch.insertClipEveryNSongs, 10);
      if (!Number.isInteger(num) || num < 0 || num > 20) {
        throw new ClipValidationError('insertClipEveryNSongs debe ser un entero entre 0 y 20.');
      }
      next.insertClipEveryNSongs = num;
    }

    if (patch.enabledCategories !== undefined) {
      if (!Array.isArray(patch.enabledCategories)) {
        throw new ClipValidationError('enabledCategories debe ser un arreglo.');
      }
      next.enabledCategories = [...new Set(patch.enabledCategories.filter((c) => CLIP_CATEGORIES.includes(c)))];
    }

    if (patch.activeGenre !== undefined) {
      const genre = String(patch.activeGenre || SCHEDULE_24H_MODE).trim();
      next.activeGenre = genre || SCHEDULE_24H_MODE;
    }
    next.scheduleVersion = 2;

    manifest.broadcastSettings = next;
    writeManifest(manifest);
    return next;
  }

  return {
    listClips,
    getClipWithPath,
    createClip,
    updateClip,
    deleteClip,
    getBroadcastSettings,
    updateBroadcastSettings,
  };
}
