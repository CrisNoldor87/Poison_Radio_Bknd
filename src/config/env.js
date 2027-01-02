import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

function parseOrigins(rawOrigins) {
  if (!rawOrigins || !rawOrigins.trim()) {
    return ['http://localhost:5173'];
  }
  return rawOrigins
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveProjectPath(rawPath, fallbackRelative = '') {
  const value = rawPath?.trim() || fallbackRelative;
  if (!value) {
    return '';
  }
  return path.isAbsolute(value) ? value : path.resolve(PROJECT_ROOT, value);
}

export function loadConfig(env = process.env) {
  const adminUsername = env.ADMIN_USERNAME?.trim() || 'admin72';
  const adminPassword = env.ADMIN_PASSWORD?.trim() || 'schizoid@27';

  return {
    nodeEnv: env.NODE_ENV || 'development',
    port: parsePositiveInt(env.PORT, 3001),
    corsOrigins: parseOrigins(env.CORS_ORIGIN),
    googleDriveFolderId: env.GOOGLE_DRIVE_FOLDER_ID?.trim() || '',
    googleServiceAccountKeyFile: resolveProjectPath(env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE),
    googleServiceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || '',
    tracksCacheTtlMs: parsePositiveInt(env.TRACKS_CACHE_TTL_SECONDS, 600) * 1000,
    metadataCacheTtlMs: parsePositiveInt(env.METADATA_CACHE_TTL_SECONDS, 900) * 1000,
    adminUsername,
    adminPassword,
    adminJwtSecret: env.ADMIN_JWT_SECRET?.trim() || '',
    clipsStorageDir: resolveProjectPath(env.CLIPS_STORAGE_DIR, './storage/clips'),
    broadcastTimezone: env.BROADCAST_TIMEZONE?.trim() || 'America/Bogota',
  };
}
