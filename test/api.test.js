import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApp } from '../src/app.js';
import { createDriveService } from '../src/services/driveService.js';

const FOLDER_ID = 'folder_poison_radio_123';
const SAMPLE_AUDIO = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8'); // 26 bytes

function createMockDrive() {
  const calls = {
    list: [],
    metadata: [],
    media: [],
  };

  const filesById = {
    track_mp3_001: {
      id: 'track_mp3_001',
      name: '01 - Poison - Talk Dirty To Me.mp3',
      mimeType: 'audio/mpeg',
      size: String(SAMPLE_AUDIO.length),
      parents: [FOLDER_ID],
      trashed: false,
      modifiedTime: '2026-01-10T10:00:00.000Z',
    },
    track_flac_002: {
      id: 'track_flac_002',
      name: '02 - Every Rose Has Its Thorn.flac',
      mimeType: 'application/octet-stream',
      size: String(SAMPLE_AUDIO.length),
      parents: [FOLDER_ID],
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
        return {
          data: {
            files: [
              filesById.track_mp3_001,
              filesById.track_flac_002,
              filesById.notes_txt_003,
            ],
          },
        };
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
        const file = filesById[params.fileId];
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
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('API completa: /health, /tracks, /stream/:fileId (200, 206, 416, HEAD, seguridad y CORS)', async (t) => {
  const { driveClient, calls } = createMockDrive();
  const config = {
    nodeEnv: 'test',
    corsOrigins: ['http://localhost:5173'],
    googleDriveFolderId: FOLDER_ID,
    tracksCacheTtlMs: 60_000,
    metadataCacheTtlMs: 300_000,
  };

  const driveService = createDriveService(config, { driveClient });
  const app = createApp(config, { driveService });
  const server = await startTestServer(app);
  t.after(() => server.close());

  await t.test('GET /api/health reporta estado ok y driveConfigured=true', async () => {
    const res = await fetch(`${server.baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.driveConfigured, true);
  });

  await t.test('GET /api/tracks lista solo pistas de audio, usa caché y soporta refresh=true', async () => {
    const res1 = await fetch(`${server.baseUrl}/api/tracks`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    const body1 = await res1.json();
    assert.equal(body1.cached, false);
    assert.equal(body1.count, 2);
    assert.deepEqual(
      body1.tracks.map((track) => ({
        id: track.id,
        title: track.title,
        mimeType: track.mimeType,
        streamUrl: track.streamUrl,
      })),
      [
        {
          id: 'track_mp3_001',
          title: '01 - Poison - Talk Dirty To Me',
          mimeType: 'audio/mpeg',
          streamUrl: '/api/stream/track_mp3_001',
        },
        {
          id: 'track_flac_002',
          title: '02 - Every Rose Has Its Thorn',
          mimeType: 'audio/flac',
          streamUrl: '/api/stream/track_flac_002',
        },
      ]
    );
    assert.equal(calls.list.length, 1);

    const res2 = await fetch(`${server.baseUrl}/api/tracks`);
    const body2 = await res2.json();
    assert.equal(body2.cached, true);
    assert.equal(calls.list.length, 1);

    const res3 = await fetch(`${server.baseUrl}/api/tracks?refresh=true`);
    const body3 = await res3.json();
    assert.equal(body3.cached, false);
    assert.equal(calls.list.length, 2);
  });

  await t.test('GET /api/stream/:fileId sin Range retorna 200 OK y el stream completo', async () => {
    const res = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.equal(res.headers.get('content-length'), '26');
    const text = await res.text();
    assert.equal(text, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  });

  await t.test('GET /api/stream/:fileId con Range acotado retorna 206 Partial Content y reenvía Range a Drive', async () => {
    const mediaCallsBefore = calls.media.length;
    const res = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: {
        Range: 'bytes=0-9',
        Origin: 'http://localhost:5173',
      },
    });

    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 0-9/26');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-length'), '10');
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    const text = await res.text();
    assert.equal(text, 'ABCDEFGHIJ');

    assert.equal(calls.media.length, mediaCallsBefore + 1);
    const lastDriveCall = calls.media.at(-1);
    assert.equal(lastDriveCall.options.responseType, 'stream');
    assert.equal(lastDriveCall.options.headers.Range, 'bytes=0-9');
  });

  await t.test('GET /api/stream/:fileId con Range abierto bytes=20- retorna los bytes restantes', async () => {
    const res = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: { Range: 'bytes=20-' },
    });

    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 20-25/26');
    assert.equal(res.headers.get('content-length'), '6');
    assert.equal(await res.text(), 'UVWXYZ');
  });

  await t.test('GET /api/stream/:fileId con Range sufijo bytes=-4 retorna los últimos 4 bytes', async () => {
    const res = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: { Range: 'bytes=-4' },
    });

    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 22-25/26');
    assert.equal(res.headers.get('content-length'), '4');
    assert.equal(await res.text(), 'WXYZ');
  });

  await t.test('GET /api/stream/:fileId con Range fuera de límites retorna 416', async () => {
    const res = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      headers: { Range: 'bytes=100-200' },
    });

    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), 'bytes */26');
  });

  await t.test('HEAD /api/stream/:fileId responde headers sin abrir stream de media en Drive', async () => {
    const mediaCallsBefore = calls.media.length;
    const res = await fetch(`${server.baseUrl}/api/stream/track_mp3_001`, {
      method: 'HEAD',
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-length'), '26');
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.equal(calls.media.length, mediaCallsBefore);
  });

  await t.test('Bloquea archivos fuera de la carpeta configurada e IDs inválidos', async () => {
    const resOutside = await fetch(`${server.baseUrl}/api/stream/secret_other_folder_004`);
    assert.equal(resOutside.status, 404);

    const resBadId = await fetch(`${server.baseUrl}/api/stream/bad$id`);
    assert.equal(resBadId.status, 400);
  });

  await t.test('Rechaza orígenes CORS no permitidos', async () => {
    const res = await fetch(`${server.baseUrl}/api/tracks`, {
      headers: { Origin: 'http://evil.example' },
    });
    assert.equal(res.status, 403);
  });
});

test('Retorna 503 DRIVE_NOT_CONFIGURED cuando faltan credenciales de Google Drive', async (t) => {
  const config = {
    nodeEnv: 'test',
    corsOrigins: ['http://localhost:5173'],
    googleDriveFolderId: '',
    googleServiceAccountKeyFile: '',
    googleServiceAccountJson: '',
    tracksCacheTtlMs: 60_000,
    metadataCacheTtlMs: 300_000,
  };

  const app = createApp(config);
  const server = await startTestServer(app);
  t.after(() => server.close());

  const res = await fetch(`${server.baseUrl}/api/tracks`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'DRIVE_NOT_CONFIGURED');
  assert.ok(Array.isArray(body.missing) && body.missing.length > 0);
});
