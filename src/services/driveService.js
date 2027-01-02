import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { buildBaselineTrackMetadata, mergeEmbeddedTags } from '../utils/trackMetadata.js';
import { parseEmbeddedAudioTags } from '../utils/audioTagReader.js';
import { resolveEffectiveTrackGenre } from '../utils/genreSchedule.js';

const DRIVE_READONLY_SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const PARENT_QUERY_BATCH_SIZE = 20;
const MAX_FOLDER_DEPTH = 8;
const TAG_PROBE_MAX_BYTES = 65_536; // 64 KB bastan para ID3v2 / FLAC / M4A / OGG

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
  if (driveMimeType === 'audio/x-m4a' || driveMimeType === 'audio/m4a') {
    return 'audio/mp4';
  }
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
  if (!file || file.mimeType === FOLDER_MIME_TYPE) {
    return false;
  }
  return resolveAudioMimeType(file.name, file.mimeType) !== null;
}

export function formatTrackTitle(fileName = '') {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  return base.trim() || fileName;
}

function stripOuterQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeCredentials(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Credenciales vacías');
  }
  if (typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

export function parseServiceAccountJson(raw) {
  const cleaned = stripOuterQuotes(String(raw || '').replace(/^\uFEFF/, ''));

  const tryJson = (text) => {
    const first = JSON.parse(text);
    if (typeof first === 'string') {
      return normalizeCredentials(JSON.parse(first));
    }
    return normalizeCredentials(first);
  };

  try {
    return tryJson(cleaned);
  } catch {
    try {
      const compactBase64 = cleaned.replace(/\s+/g, '');
      const decoded = Buffer.from(compactBase64, 'base64')
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .trim();
      return tryJson(decoded);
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

function naturalCompare(a = '', b = '') {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export function createDriveService(config, options = {}) {
  const {
    driveClient: injectedDriveClient = null,
    now = () => Date.now(),
  } = options;

  let cachedDriveClient = injectedDriveClient;
  let tracksCache = { tracks: null, genres: null, expiresAt: 0 };
  let allowedFolderIds = new Set(config.googleDriveFolderId ? [config.googleDriveFolderId] : []);
  const metadataCache = new Map();
  const embeddedTagsCache = new Map();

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

  async function listChildrenBatch(drive, parentIds) {
    const parentsClause = parentIds
      .map((id) => `'${escapeDriveQueryValue(id)}' in parents`)
      .join(' or ');
    const query = `(${parentsClause}) and trashed = false`;

    const files = [];
    let pageToken;

    do {
      const response = await drive.files.list({
        q: query,
        fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime, parents)',
        pageSize: 1000,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      const batch = response.data?.files || [];
      files.push(...batch);
      pageToken = response.data?.nextPageToken || undefined;
    } while (pageToken);

    return files;
  }

  async function listTracks({ forceRefresh = false } = {}) {
    const currentTime = now();
    if (!forceRefresh && tracksCache.tracks && tracksCache.expiresAt > currentTime) {
      return {
        tracks: tracksCache.tracks,
        genres: tracksCache.genres,
        cached: true,
      };
    }

    const drive = getDriveClient();
    const rootFolderId = config.googleDriveFolderId;

    const folderMetaById = new Map();
    folderMetaById.set(rootFolderId, {
      id: rootFolderId,
      genre: 'General',
      pathParts: [],
    });

    const visitedFolderIds = new Set([rootFolderId]);
    let currentLevelIds = [rootFolderId];
    const discoveredAudio = [];
    const seenAudioIds = new Set();

    for (let depth = 0; depth < MAX_FOLDER_DEPTH && currentLevelIds.length > 0; depth++) {
      const nextLevelIds = [];

      for (let i = 0; i < currentLevelIds.length; i += PARENT_QUERY_BATCH_SIZE) {
        const batchIds = currentLevelIds.slice(i, i + PARENT_QUERY_BATCH_SIZE);
        const children = await listChildrenBatch(drive, batchIds);

        for (const file of children) {
          const parentId =
            (Array.isArray(file.parents) &&
              file.parents.find((pid) => folderMetaById.has(pid))) ||
            (batchIds.length === 1 ? batchIds[0] : null);

          const parentMeta = parentId ? folderMetaById.get(parentId) : null;
          if (!parentMeta) {
            continue;
          }

          if (file.mimeType === FOLDER_MIME_TYPE) {
            if (!visitedFolderIds.has(file.id)) {
              visitedFolderIds.add(file.id);
              const pathParts = [...parentMeta.pathParts, file.name];
              folderMetaById.set(file.id, {
                id: file.id,
                genre: pathParts[0] || 'General',
                pathParts,
              });
              nextLevelIds.push(file.id);
            }
          } else if (isSupportedAudioFile(file) && !seenAudioIds.has(file.id)) {
            seenAudioIds.add(file.id);
            discoveredAudio.push({
              file,
              parentId,
              pathParts: [...parentMeta.pathParts],
              genre: parentMeta.genre,
              folder: parentMeta.pathParts.join(' / ') || 'General',
            });
          }
        }
      }

      currentLevelIds = nextLevelIds;
    }

    discoveredAudio.sort(
      (a, b) =>
        naturalCompare(a.genre, b.genre) ||
        naturalCompare(a.folder, b.folder) ||
        naturalCompare(a.file.name, b.file.name)
    );

    allowedFolderIds = visitedFolderIds;

    const tracks = discoveredAudio.map(({ file, parentId, pathParts, genre, folder }) => {
      const mimeType = resolveAudioMimeType(file.name, file.mimeType);
      const size = Number.parseInt(file.size, 10);
      const baseline = buildBaselineTrackMetadata({
        fileName: file.name,
        pathParts,
        mimeType,
      });
      const cachedEmbedded = embeddedTagsCache.get(file.id);
      const refined = cachedEmbedded ? mergeEmbeddedTags(baseline, cachedEmbedded) : baseline;
      const effectiveGenre = resolveEffectiveTrackGenre({
        topGenre: genre || refined.genre,
        folder,
        artist: refined.artist,
        tagGenre: refined.tagGenre || '',
      });

      const normalized = {
        id: file.id,
        name: file.name,
        title: refined.title,
        artist: refined.artist,
        album: refined.album,
        year: refined.year,
        trackNumber: refined.trackNumber,
        genre: effectiveGenre,
        tagGenre: refined.tagGenre || '',
        format: refined.format,
        quality: refined.quality,
        metadataSource: refined.metadataSource,
        folder,
        mimeType,
        size: Number.isFinite(size) ? size : 0,
        modifiedTime: file.modifiedTime || null,
        streamUrl: `/api/stream/${encodeURIComponent(file.id)}`,
      };

      metadataCache.set(file.id, {
        data: {
          ...normalized,
          parents: file.parents?.length ? file.parents : [parentId],
        },
        expiresAt: currentTime + config.metadataCacheTtlMs,
      });

      return normalized;
    });

    const genres = [...new Set(tracks.map((track) => track.genre))].sort(naturalCompare);

    tracksCache = {
      tracks,
      genres,
      expiresAt: currentTime + config.tracksCacheTtlMs,
    };

    return {
      tracks,
      genres,
      cached: false,
    };
  }

  async function isAncestorOfRoot(drive, parents = []) {
    if (!config.googleDriveFolderId) {
      return true;
    }

    const queue = parents.filter(Boolean);
    const checked = new Set();
    let steps = 0;

    while (queue.length > 0 && steps < MAX_FOLDER_DEPTH * 2) {
      const folderId = queue.shift();
      if (allowedFolderIds.has(folderId)) {
        return true;
      }
      if (checked.has(folderId)) {
        continue;
      }
      checked.add(folderId);
      steps += 1;

      try {
        const res = await drive.files.get({
          fileId: folderId,
          fields: 'id, parents, trashed',
          supportsAllDrives: true,
        });
        const folder = res.data;
        if (!folder || folder.trashed) {
          continue;
        }
        if (Array.isArray(folder.parents)) {
          for (const nextParent of folder.parents) {
            if (allowedFolderIds.has(nextParent)) {
              allowedFolderIds.add(folderId);
              return true;
            }
            if (!checked.has(nextParent)) {
              queue.push(nextParent);
            }
          }
        }
      } catch {
        // Si no podemos inspeccionar un ancestro, simplemente no autorizamos esa rama
      }
    }

    return false;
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
    if (!file || file.trashed || !isSupportedAudioFile(file)) {
      throw new TrackNotFoundError();
    }

    const inConfiguredTree = await isAncestorOfRoot(drive, file.parents || []);
    if (!inConfiguredTree) {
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

  async function collectStreamBuffer(stream, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;

      const finish = () => {
        if (stream && !stream.destroyed) {
          stream.destroy();
        }
        resolve(Buffer.concat(chunks, Math.min(total, maxBytes)));
      };

      stream.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buf);
        total += buf.length;
        if (total >= maxBytes) {
          finish();
        }
      });
      stream.on('end', finish);
      stream.on('error', reject);
    });
  }

  async function readEmbeddedTags(fileId, fileSize = 0) {
    if (!fileId) return null;
    if (embeddedTagsCache.has(fileId)) {
      return embeddedTagsCache.get(fileId);
    }

    try {
      const probeEnd =
        fileSize > 0 ? Math.min(TAG_PROBE_MAX_BYTES - 1, fileSize - 1) : TAG_PROBE_MAX_BYTES - 1;
      if (probeEnd < 10) {
        embeddedTagsCache.set(fileId, null);
        return null;
      }

      const { stream } = await getTrackStream(fileId, `bytes=0-${probeEnd}`);
      const headBuf = await collectStreamBuffer(stream, TAG_PROBE_MAX_BYTES);
      let tags = parseEmbeddedAudioTags(headBuf);

      // Si es MP3 sin cabecera ID3v2, revisamos los últimos 128 bytes buscando ID3v1
      if (!tags && fileSize > 256) {
        const tailStart = Math.max(0, fileSize - 128);
        const tailEnd = fileSize - 1;
        const tailRes = await getTrackStream(fileId, `bytes=${tailStart}-${tailEnd}`);
        const tailBuf = await collectStreamBuffer(tailRes.stream, 128);
        tags = parseEmbeddedAudioTags(headBuf, tailBuf);
      }

      embeddedTagsCache.set(fileId, tags || null);
      return tags || null;
    } catch {
      return null;
    }
  }

  function clearCaches() {
    tracksCache = { tracks: null, genres: null, expiresAt: 0 };
    allowedFolderIds = new Set(config.googleDriveFolderId ? [config.googleDriveFolderId] : []);
    metadataCache.clear();
  }

  return {
    getConfigurationStatus,
    listTracks,
    getTrackMetadata,
    getTrackStream,
    readEmbeddedTags,
    clearCaches,
  };
}
