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

export function loadConfig(env = process.env) {
  const keyFileRaw = env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE?.trim() || '';
  const keyFilePath = keyFileRaw
    ? path.isAbsolute(keyFileRaw)
      ? keyFileRaw
      : path.resolve(PROJECT_ROOT, keyFileRaw)
    : '';

  return {
    nodeEnv: env.NODE_ENV || 'development',
    port: parsePositiveInt(env.PORT, 3001),
    corsOrigins: parseOrigins(env.CORS_ORIGIN),
    googleDriveFolderId: env.GOOGLE_DRIVE_FOLDER_ID?.trim() || '',
    googleServiceAccountKeyFile: keyFilePath,
    googleServiceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() || '',
    tracksCacheTtlMs: parsePositiveInt(env.TRACKS_CACHE_TTL_SECONDS, 60) * 1000,
    metadataCacheTtlMs: parsePositiveInt(env.METADATA_CACHE_TTL_SECONDS, 300) * 1000,
  };
}
