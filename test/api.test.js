import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/app.js';
import { createDriveService, parseServiceAccountJson } from '../src/services/driveService.js';

const FOLDER_ID = 'folder_schizoid_radio_123';
const GENRE_METAL_ID = 'folder_genre_metal';
const ARTIST_SABBATH_ID = 'folder_artist_sabbath';
const GENRE_POSTPUNK_ID = 'folder_genre_postpunk';
const SAMPLE_AUDIO = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8'); // 26 bytes

function createTempClipsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'schizoid-radio-clips-'));
}

function createMockDrive() {
  const calls = {
    list: [],
    metadata: [],
    media: [],
  };

  const itemsById = {
    [GENRE_METAL_ID]: {
      id: GENRE_METAL_ID,
      name: 'Metal',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [FOLDER_ID],
      trashed: false,
    },
    [ARTIST_SABBATH_ID]: {
      id: ARTIST_SABBATH_ID,
      name: 'Sabbath',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [GENRE_METAL_ID],
      trashed: false,
    },
    [GENRE_POSTPUNK_ID]: {
      id: GENRE_POSTPUNK_ID,
      name: 'Post punk',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [FOLDER_ID],
      trashed: false,
    },
    track_mp3_001: {
      id: 'track_mp3_001',
      name: '01 - Paranoid.mp3',
      mimeType: 'audio/mpeg',
      size: String(SAMPLE_AUDIO.length),
      parents: [ARTIST_SABBATH_ID],
      trashed: false,
      modifiedTime: '2026-01-10T10:00:00.000Z',
    },
    track_flac_002: {
      id: 'track_flac_002',
      name: '02 - Bizarre Love Triangle.flac',
      mimeType: 'application/octet-stream',
      size: String(SAMPLE_AUDIO.length),
      parents: [GENRE_POSTPUNK_ID],
      trashed: false,
      modifiedTime: '2026-01-11T10:00:00.000Z',
    },
    notes_txt_003: {
      id: 'notes_txt_003',
      name: 'setlist.txt',
      mimeType: 'text/plain',
      size: '42',
      parents: [FOLDER_ID],
      trashed: false,
    },
    secret_other_folder_004: {
      id: 'secret_other_folder_004',
      name: 'private.mp3',
      mimeType: 'audio/mpeg',
      size: String(SAMPLE_AUDIO.length),
      parents: ['another_folder_999'],
      trashed: false,
    },
  };

  const driveClient = {
    files: {
      async list(params) {
        calls.list.push(params);
        const matchedParents = [...params.q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]);
        const parentSet = new Set(matchedParents);
        const files = Object.values(itemsById).filter(
          (item) => !item.trashed && item.parents.some((pid) => parentSet.has(pid))
        );
        return { data: { files } };
      },
      async get(params, options = {}) {
        if (params.alt === 'media') {
          calls.media.push({ params, options });
          const rangeHeader = options?.headers?.Range;
          let slice = SAMPLE_AUDIO;
          let status = 200;

          if (rangeHeader) {
            const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
            assert.ok(match, `Range header inesperado hacia Drive: ${rangeHeader}`);
            const start = Number.parseInt(match[1], 10);
            const end = Number.parseInt(match[2], 10);
            slice = SAMPLE_AUDIO.subarray(start, end + 1);
            status = 206;
          }

          return {
            status,
            headers: {
              'content-length': String(slice.length),
            },
            data: Readable.from([slice]),
          };
        }

        calls.metadata.push(params);
        const file = itemsById[params.fileId];
        if (!file) {
          const err = new Error('Not Found');
          err.code = 404;
          throw err;
        }
        return { data: file };
      },
    },
  };

  return { driveClient, calls };
}

async function startTestServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            app.locals.services?.broadcastService?.stop();
            server.close(done);
          }),
      });
    });
  });
}

test('API completa de Schizoid Radio: /health, /tracks, /broadcast, /stream, /admin y clips', async (t) => {
  const { driveClient, calls } = createMockDrive();
  const clipsDir = createTempClipsDir();
  const config = {
    nodeEnv: 'test',
    corsOrigins: ['http://localhost:5173'],
    googleDriveFolderId: FOLDER_ID,
    tracksCacheTtlMs: 60_000,
    metadataCacheTtlMs: 300_000,
    adminUsername: 'admin72',
    adminPassword: 'schizoid@27',
    adminJwtSecret: 'test-secret-schizoid',
    clipsStorageDir: clipsDir,
  };

  const driveService = createDriveService(config, { driveClient });
  const app = createApp(config, { driveService });
  const server = await startTestServer(app);
  t.after(async () => {
    await server.close();
    fs.rmSync(clipsDir, { recursive: true, force: true });
  });

  await t.test('GET /api/health reporta Schizoid Radio y driveConfigured=true', async () => {
    const res = await fetch(`${server.baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'schizoid-radio-bknd');
    assert.equal(body.stationName, 'Schizoid Radio');
    assert.equal(body.driveConfigured, true);
  });

  await t.test('GET /api/tracks recorre subcarpetas anidadas, agrupa géneros y soporta ?genre', async () => {
    const res1 = await fetch(`${server.baseUrl}/api/tracks`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    const body1 = await res1.json();
    assert.equal(body1.cached, false);
    assert.equal(body1.count, 2);
    assert.deepEqual(body1.genres, ['Metal', 'Post punk']);

    const listCallsAfterFirst = calls.list.length;
    const res2 = await fetch(`${server.baseUrl}/api/tracks?genre=Metal`);
    const body2 = await res2.json();
    assert.equal(body2.cached, true);
    assert.equal(body2.count, 1);
    assert.equal(body2.tracks[0].id, 'track_mp3_001');
    assert.equal(calls.list.length, listCallsAfterFirst);
  });

  await t.test('GET /api/broadcast/now entrega emisión única sincronizada y permite calibrar duración', async () => {
    const resA = await fetch(`${server.baseUrl}/api/broadcast/now`);
    const resB = await fetch(`${server.baseUrl}/api/broadcast/now`);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);

    const stateA = await resA.json();
    const stateB = await resB.json();
    assert.equal(stateA.stationName, 'Schizoid Radio');
    assert.equal(stateA.live, true);
    assert.ok(stateA.currentItem);
    assert.equal(stateA.currentItem.queueKey, stateB.currentItem.queueKey);
    assert.equal(stateA.currentItem.id, stateB.currentItem.id);

    const syncRes = await fetch(`${server.baseUrl}/api/broadcast/sync-duration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        itemId: stateA.currentItem.id,
        durationSeconds: 185.4,
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.durationSeconds, 185.4);
  });

  await t.test('GET /api/stream/:fileId soporta 200, 206 (acotado, abierto, sufijo), 416, HEAD y seguridad', async () => {
    const resFull = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`);
    assert.equal(resFull.status, 200);
    assert.equal(resFull.headers.get('accept-ranges'), 'bytes');
    assert.equal(await resFull.text(), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    driveService.clearCaches();
    const resRange = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: {
        Range: 'bytes=0-9',
        Origin: 'http://localhost:5173',
      },
    });
    assert.equal(resRange.status, 206);
    assert.equal(resRange.headers.get('content-range'), 'bytes 0-9/26');
    assert.equal(resRange.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(await resRange.text(), 'ABCDEFGHIJ');

    const resOpen = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: { Range: 'bytes=20-' },
    });
    assert.equal(resOpen.status, 206);
    assert.equal(await resOpen.text(), 'UVWXYZ');

    const resSuffix = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: { Range: 'bytes=-4' },
    });
    assert.equal(resSuffix.status, 206);
    assert.equal(await resSuffix.text(), 'WXYZ');

    const res416 = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: { Range: 'bytes=100-200' },
    });
    assert.equal(res416.status, 416);

    const mediaBeforeHead = calls.media.length;
    const resHead = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, { method: 'HEAD' });
    assert.equal(resHead.status, 200);
    assert.equal(calls.media.length, mediaBeforeHead);

    const resOutside = await fetch(`${server.baseUrl}/api/stream/secret_other_folder_004`);
    assert.equal(resOutside.status, 404);

    const resBadId = await fetch(`${server.baseUrl}/api/stream/bad$id`);
    assert.equal(resBadId.status, 400);
  });

  await t.test('Admin login, subida de jingles/conectores, streaming 206 de clip y control de cabina', async () => {
    const unauthRes = await fetch(`${server.baseUrl}/api/admin/clips`);
    assert.equal(unauthRes.status, 401);

    const badLogin = await fetch(`${server.baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin72', password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    const okLogin = await fetch(`${server.baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin72', password: 'schizoid@27' }),
    });
    assert.equal(okLogin.status, 200);
    const { token, user } = await okLogin.json();
    assert.equal(user.username, 'admin72');
    assert.ok(token);

    const meRes = await fetch(`${server.baseUrl}/api/admin/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.status, 200);

    // Subir una cuña/jingle en multipart/form-data
    const clipBytes = Buffer.from('0123456789SCHIZOIDJINGLE', 'utf8');
    const form = new FormData();
    form.append('file', new Blob([clipBytes], { type: 'audio/mpeg' }), 'cuna-identificador.mp3');
    form.append('title', 'Identificador Schizoid Radio');
    form.append('category', 'jingle');
    form.append('durationSeconds', '14.5');
    form.append('notes', 'Cuña principal de entrada');

    const uploadRes = await fetch(`${server.baseUrl}/api/admin/clips`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const { clip } = await uploadRes.json();
    assert.equal(clip.title, 'Identificador Schizoid Radio');
    assert.equal(clip.category, 'jingle');
    assert.equal(clip.durationSeconds, 14.5);

    // Stream parcial 206 del clip subido
    const clipStreamRes = await fetch(`${server.baseUrl}${clip.streamUrl}`, {
      headers: {
        Range: 'bytes=10-17',
        Origin: 'http://localhost:5173',
      },
    });
    assert.equal(clipStreamRes.status, 206);
    assert.equal(clipStreamRes.headers.get('content-range'), `bytes 10-17/${clipBytes.length}`);
    assert.equal(clipStreamRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(await clipStreamRes.text(), 'SCHIZOID');

    // Disparar el jingle inmediatamente al aire
    const triggerRes = await fetch(`${server.baseUrl}/api/admin/broadcast/trigger-clip`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clipId: clip.id, mode: 'now' }),
    });
    assert.equal(triggerRes.status, 200);
    const { state: afterTrigger } = await triggerRes.json();
    assert.equal(afterTrigger.currentItem.type, 'clip');
    assert.equal(afterTrigger.currentItem.id, clip.id);

    // Actualizar configuración de rotación y saltar pista
    const cfgRes = await fetch(`${server.baseUrl}/api/admin/broadcast/config`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ insertClipEveryNSongs: 3, activeGenre: 'Metal' }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.broadcastSettings.insertClipEveryNSongs, 3);
    assert.equal(cfgBody.broadcastSettings.activeGenre, 'Metal');

    const skipRes = await fetch(`${server.baseUrl}/api/admin/broadcast/skip`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(skipRes.status, 200);
    const { state: afterSkip } = await skipRes.json();
    assert.notEqual(afterSkip.currentItem.id, clip.id);

    // Editar y eliminar clip
    const patchClip = await fetch(`${server.baseUrl}/api/admin/clips/${clip.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled: false, category: 'connector' }),
    });
    assert.equal(patchClip.status, 200);
    const patchedBody = await patchClip.json();
    assert.equal(patchedBody.clip.enabled, false);
    assert.equal(patchedBody.clip.category, 'connector');

    const delClip = await fetch(`${server.baseUrl}/api/admin/clips/${clip.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delClip.status, 200);

    const afterDelStream = await fetch(`${server.baseUrl}${clip.streamUrl}`);
    assert.equal(afterDelStream.status, 404);
  });

  await t.test('Rechaza orígenes CORS no permitidos', async () => {
    const res = await fetch(`${server.baseUrl}/api/tracks`, {
      headers: { Origin: 'http://evil.example' },
    });
    assert.equal(res.status, 403);
  });
});

test('Retorna 503 DRIVE_NOT_CONFIGURED cuando faltan credenciales de Google Drive', async (t) => {
  const clipsDir = createTempClipsDir();
  const config = {
    nodeEnv: 'test',
    corsOrigins: ['http://localhost:5173'],
    googleDriveFolderId: '',
    googleServiceAccountKeyFile: '',
    googleServiceAccountJson: '',
    tracksCacheTtlMs: 60_000,
    metadataCacheTtlMs: 300_000,
    clipsStorageDir: clipsDir,
  };

  const app = createApp(config);
  const server = await startTestServer(app);
  t.after(async () => {
    await server.close();
    fs.rmSync(clipsDir, { recursive: true, force: true });
  });

  const res = await fetch(`${server.baseUrl}/api/tracks`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'DRIVE_NOT_CONFIGURED');
  assert.ok(Array.isArray(body.missing) && body.missing.length > 0);
});

test('parseServiceAccountJson acepta JSON plano, base64, comillas externas y saltos de línea', () => {
  const sample = { client_email: 'bot@test.iam.gserviceaccount.com', private_key: 'line1\\nline2' };
  const rawJson = JSON.stringify(sample);
  const b64 = Buffer.from(rawJson, 'utf8').toString('base64');

  assert.equal(parseServiceAccountJson(rawJson).private_key, 'line1\nline2');
  assert.equal(parseServiceAccountJson(`"${b64}"`).client_email, sample.client_email);
  assert.equal(
    parseServiceAccountJson(`${b64.slice(0, 20)}\n${b64.slice(20)}`).client_email,
    sample.client_email
  );
});
