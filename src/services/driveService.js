import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';

const DRIVE_READONLY_SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];

const AUDIO_EXTENSION_MIME_MAP = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

export class DriveConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DriveConfigError';
    this.statusCode = 503;
  }
}

export class TrackNotFoundError extends Error {
  constructor(message = 'Pista de audio no encontrada en la carpeta de radio.') {
    super(message);
    this.name = 'TrackNotFoundError';
    this.statusCode = 404;
  }
}

export function resolveAudioMimeType(fileName = '', driveMimeType = '') {
  if (driveMimeType && driveMimeType.startsWith('audio/')) {
    return driveMimeType;
  }
  const ext = path.extname(fileName).toLowerCase();
  if (AUDIO_EXTENSION_MIME_MAP[ext]) {
    return AUDIO_EXTENSION_MIME_MAP[ext];
  }
  return null;
}

export function isSupportedAudioFile(file) {
  if (!file || file.mimeType === 'application/vnd.google-apps.folder') {
    return false;
  }
  return resolveAudioMimeType(file.name, file.mimeType) !== null;
}

export function formatTrackTitle(fileName = '') {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  return base.trim() || fileName;
}

function parseServiceAccountJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch {
      throw new DriveConfigError(
        'GOOGLE_SERVICE_ACCOUNT_JSON no contiene un JSON válido (ni texto plano ni base64).'
      );
    }
  }
}

function escapeDriveQueryValue(value) {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function createDriveService(config, options = {}) {
  const {
    driveClient: injectedDriveClient = null,
    now = () => Date.now(),
  } = options;

  let cachedDriveClient = injectedDriveClient;
  let tracksCache = { data: null, expiresAt: 0 };
  const metadataCache = new Map();

  function getConfigurationStatus() {
    if (injectedDriveClient) {
      return { configured: true, missing: [] };
    }

    const missing = [];
    if (!config.googleDriveFolderId) {
      missing.push('GOOGLE_DRIVE_FOLDER_ID');
    }

    const hasInlineJson = Boolean(config.googleServiceAccountJson);
    const hasKeyFile = Boolean(
      config.googleServiceAccountKeyFile && fs.existsSync(config.googleServiceAccountKeyFile)
    );

    if (!hasInlineJson && !hasKeyFile) {
      missing.push('GOOGLE_SERVICE_ACCOUNT_KEY_FILE (archivo existente) o GOOGLE_SERVICE_ACCOUNT_JSON');
    }

    return {
      configured: missing.length === 0,
      missing,
    };
  }

  function getDriveClient() {
    if (cachedDriveClient) {
      return cachedDriveClient;
    }

    const status = getConfigurationStatus();
    if (!status.configured) {
      throw new DriveConfigError(
        `Google Drive API no está configurada. Falta configurar: ${status.missing.join(', ')}.`
      );
    }

    let auth;
    if (config.googleServiceAccountJson) {
      const credentials = parseServiceAccountJson(config.googleServiceAccountJson);
      auth = new google.auth.GoogleAuth({
        credentials,
        scopes: DRIVE_READONLY_SCOPES,
      });
    } else {
      auth = new google.auth.GoogleAuth({
        keyFile: config.googleServiceAccountKeyFile,
        scopes: DRIVE_READONLY_SCOPES,
      });
    }

    cachedDriveClient = google.drive({ version: 'v3', auth });
    return cachedDriveClient;
  }

  async function listTracks({ forceRefresh = false } = {}) {
    const currentTime = now();
    if (!forceRefresh && tracksCache.data && tracksCache.expiresAt > currentTime) {
      return {
        tracks: tracksCache.data,
        cached: true,
      };
    }

    const drive = getDriveClient();
    const folderId = escapeDriveQueryValue(config.googleDriveFolderId);
    const query = `'${folderId}' in parents and trashed = false`;

    const allFiles = [];
    let pageToken;

    do {
      const response = await drive.files.list({
        q: query,
        fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime)',
        orderBy: 'name_natural',
        pageSize: 100,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      const batch = response.data?.files || [];
      allFiles.push(...batch);
      pageToken = response.data?.nextPageToken || undefined;
    } while (pageToken);

    const tracks = allFiles
      .filter(isSupportedAudioFile)
      .map((file) => {
        const mimeType = resolveAudioMimeType(file.name, file.mimeType);
        const size = Number.parseInt(file.size, 10);
        const normalized = {
          id: file.id,
          name: file.name,
          title: formatTrackTitle(file.name),
          mimeType,
          size: Number.isFinite(size) ? size : 0,
          modifiedTime: file.modifiedTime || null,
          streamUrl: `/api/stream/${encodeURIComponent(file.id)}`,
        };

        // Precargamos la caché de metadatos para acelerar el primer play/seek
        metadataCache.set(file.id, {
          data: {
            ...normalized,
            parents: [config.googleDriveFolderId],
          },
          expiresAt: currentTime + config.metadataCacheTtlMs,
        });

        return normalized;
      });

    tracksCache = {
      data: tracks,
      expiresAt: currentTime + config.tracksCacheTtlMs,
    };

    return {
      tracks,
      cached: false,
    };
  }

  async function getTrackMetadata(fileId) {
    const currentTime = now();
    const cached = metadataCache.get(fileId);
    if (cached && cached.expiresAt > currentTime) {
      return cached.data;
    }

    const drive = getDriveClient();
    let response;
    try {
      response = await drive.files.get({
        fileId,
        fields: 'id, name, mimeType, size, parents, trashed, modifiedTime',
        supportsAllDrives: true,
      });
    } catch (err) {
      const code = err?.code || err?.response?.status;
      if (code === 404) {
        throw new TrackNotFoundError();
      }
      throw err;
    }

    const file = response.data;
    const inConfiguredFolder =
      !config.googleDriveFolderId ||
      (Array.isArray(file?.parents) && file.parents.includes(config.googleDriveFolderId));

    if (!file || file.trashed || !inConfiguredFolder || !isSupportedAudioFile(file)) {
      throw new TrackNotFoundError();
    }

    const mimeType = resolveAudioMimeType(file.name, file.mimeType);
    const size = Number.parseInt(file.size, 10);
    const metadata = {
      id: file.id,
      name: file.name,
      title: formatTrackTitle(file.name),
      mimeType,
      size: Number.isFinite(size) ? size : 0,
      modifiedTime: file.modifiedTime || null,
      parents: file.parents || [],
    };

    metadataCache.set(fileId, {
      data: metadata,
      expiresAt: currentTime + config.metadataCacheTtlMs,
    });

    return metadata;
  }

  async function getTrackStream(fileId, rangeHeader) {
    const drive = getDriveClient();
    const requestOptions = {
      responseType: 'stream',
    };

    if (rangeHeader) {
      requestOptions.headers = { Range: rangeHeader };
    }

    const response = await drive.files.get(
      {
        fileId,
        alt: 'media',
        supportsAllDrives: true,
      },
      requestOptions
    );

    return {
      stream: response.data,
      status: response.status,
      headers: response.headers || {},
    };
  }

  function clearCaches() {
    tracksCache = { data: null, expiresAt: 0 };
    metadataCache.clear();
  }

  return {
    getConfigurationStatus,
    listTracks,
    getTrackMetadata,
    getTrackStream,
    clearCaches,
  };
}
